//! Native Win32 Agent candidate. Source baseline v195 Program.cs PairLogin,
//! RestoreSession and protected logout/exit. The authenticated HA/Confirm
//! lifecycle is wired below; incomplete product parity remains release-held.
use supra_agent_core::windows_logs::{self,Code as LogCode,Log};
use supra_agent_core::{auth,usage_view::{self,Window as UsageWindow,Snapshot as UsageSnapshot},local_identity::{LocalPaths,single_instance::{MainInstance,Launch}},
    windows_runtime::{SessionRuntime,NativeBusiness,Error},windows_session,
    ha_runtime::Local,ha_wire::Role,HistoryView,usage_guard,vps_reclaim::Notice,vps_wire::Decision,
    windows_browser_runtime::WebSession,windows_host_window::{HostWindow,VisualProbe},windows_network::{self,Mode},shared_schedule::{Action as ScheduleAction,View as ScheduleView}};
use std::{cell::{Cell,RefCell},ffi::c_void,io,path::PathBuf,ptr,
    sync::{mpsc::{self,Sender,Receiver,RecvTimeoutError},Arc,Mutex,atomic::{AtomicBool,AtomicU64,Ordering}},thread,time::{Duration,Instant}};

#[path="desktop_resources.rs"]
mod desktop_resources;
#[path="desktop_chart.rs"]
mod desktop_chart;
#[path="agent_theme.rs"]
mod agent_theme;
#[path="agent_usage_cards.rs"]
mod agent_usage_cards;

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
struct ScrollInfo{size:u32,mask:u32,min:i32,max:i32,page:u32,pos:i32,track:i32}
impl ScrollInfo{fn new(mask:u32)->Self{Self{size:std::mem::size_of::<Self>()as u32,mask,min:0,max:0,page:0,pos:0,track:0}}}
#[repr(C)]
struct GuiThreadInfo{size:u32,flags:u32,active:H,focus:H,capture:H,menu_owner:H,move_size:H,caret:H,caret_rect:Rect}
#[repr(C)]
struct Msg{hwnd:H,msg:u32,w:usize,l:isize,time:u32,point:Point,private:u32}
#[repr(C)]
struct MinMax{reserved:Point,max_size:Point,max_pos:Point,min_track:Point,max_track:Point}
#[repr(C)]
struct MonitorInfo{size:u32,monitor:Rect,work:Rect,flags:u32}
// Full NOTIFYICONDATAW layout, including the GUID and balloon icon fields.
#[repr(C)]
struct NotifyIconData{size:u32,window:H,id:u32,flags:u32,callback:u32,icon:H,tip:[u16;128],
    state:u32,state_mask:u32,info:[u16;256],version:u32,info_title:[u16;64],info_flags:u32,
    guid:[u8;16],balloon_icon:H}
#[link(name="user32")]
extern "system"{
    fn RegisterClassW(class:*const WndClass)->u16;
    fn CreateWindowExW(ex:u32,class:*const u16,title:*const u16,style:u32,x:i32,y:i32,
        width:i32,height:i32,parent:H,menu:H,instance:H,param:*mut c_void)->H;
    fn DefWindowProcW(hwnd:H,msg:u32,w:usize,l:isize)->isize;
    fn DestroyWindow(hwnd:H)->i32;
    fn ShowWindow(hwnd:H,command:i32)->i32;
    fn UpdateWindow(hwnd:H)->i32;
    fn InvalidateRect(hwnd:H,rect:*const Rect,erase:i32)->i32;
    fn SetForegroundWindow(hwnd:H)->i32;
    fn EnableWindow(hwnd:H,enable:i32)->i32;
    fn SetFocus(hwnd:H)->H;
    fn GetWindowTextLengthW(hwnd:H)->i32;
    fn GetWindowThreadProcessId(hwnd:H,process:*mut u32)->u32;
    fn GetGUIThreadInfo(thread:u32,info:*mut GuiThreadInfo)->i32;
    fn GetClassNameW(hwnd:H,name:*mut u16,max:i32)->i32;
    fn GetWindowTextW(hwnd:H,text:*mut u16,max:i32)->i32;
    fn SetWindowTextW(hwnd:H,text:*const u16)->i32;
    fn GetClientRect(hwnd:H,rect:*mut Rect)->i32;
    fn GetWindowRect(hwnd:H,rect:*mut Rect)->i32;
    fn AdjustWindowRectEx(rect:*mut Rect,style:u32,menu:i32,ex:u32)->i32;
    fn GetKeyState(key:i32)->i16;
    fn MoveWindow(hwnd:H,x:i32,y:i32,w:i32,h:i32,repaint:i32)->i32;
    fn SetWindowPos(hwnd:H,after:H,x:i32,y:i32,w:i32,h:i32,flags:u32)->i32;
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
    fn MonitorFromWindow(hwnd:H,flags:u32)->H;
    fn GetMonitorInfoW(monitor:H,info:*mut MonitorInfo)->i32;
    fn LoadIconW(instance:H,name:*const u16)->H;
    fn GetClassLongPtrW(hwnd:H,index:i32)->usize;
    fn RegisterWindowMessageW(name:*const u16)->u32;
    fn CreatePopupMenu()->H;
    fn AppendMenuW(menu:H,flags:u32,id:usize,text:*const u16)->i32;
    fn TrackPopupMenu(menu:H,flags:u32,x:i32,y:i32,reserved:i32,window:H,rect:*const Rect)->i32;
    fn DestroyMenu(menu:H)->i32;
    fn GetCursorPos(point:*mut Point)->i32;
    fn WindowFromPoint(point:Point)->H;
    fn GetAncestor(hwnd:H,flags:u32)->H;
    fn IsWindowEnabled(hwnd:H)->i32;
    fn GetSystemMetrics(index:i32)->i32;
    fn GetScrollInfo(hwnd:H,bar:i32,info:*mut ScrollInfo)->i32;
    fn SetScrollInfo(hwnd:H,bar:i32,info:*const ScrollInfo,redraw:i32)->i32;
    fn ShowScrollBar(hwnd:H,bar:i32,show:i32)->i32;
    fn IsWindowVisible(hwnd:H)->i32;
    fn IsWindow(hwnd:H)->i32;
    fn IsIconic(hwnd:H)->i32;
    fn SetTimer(hwnd:H,id:usize,ms:u32,callback:usize)->usize;
    fn KillTimer(hwnd:H,id:usize)->i32;
}
#[link(name="shell32")]
extern "system"{fn Shell_NotifyIconW(message:u32,data:*mut NotifyIconData)->i32;}
#[link(name="kernel32")]
extern "system"{fn GetModuleHandleW(name:*const u16)->H;}
#[link(name="gdi32")]
extern "system"{fn GetStockObject(index:i32)->H;}
const WS_CHILD:u32=0x40000000;
const WS_VISIBLE:u32=0x10000000;
const WS_TABSTOP:u32=0x00010000;
const WS_OVERLAPPEDWINDOW:u32=0x00cf0000;
const WS_AGENT_MAIN:u32=0x800a0000; // v195 borderless, retain system close/minimize
const WM_SIZE:u32=5;
const WM_SHOWWINDOW:u32=0x18;
const WM_TIMER:u32=0x113;
const DESKTOP_TIMER:usize=201;
const ROSTER_NOTICE_TIMER:usize=203;
const VISUAL_PROBE_TIMER:usize=204;
const ROSTER_NOTICE_FIRST:u16=214;
const ROSTER_NOTICE_COUNT:usize=5;
const ID_DESKTOP_INTERVAL:u16=175;
const ID_USAGE_TAB:u16=176;
const ID_USAGE_RANGE:u16=177;
const ID_USAGE_REFRESH:u16=178;
const ID_UPDATE:u16=179;
const ID_LOG_OPEN:u16=180;
const ID_LOG_SEND:u16=181;
const ID_SUPPORT_LOG:u16=182;
const ID_NETWORK_CONFIG:u16=183;
const ID_NETWORK_TEST:u16=184;
const WM_CLOSE:u32=0x10;
const WM_DESTROY:u32=2;
const WM_QUIT:u32=0x12;
const WM_GETMINMAXINFO:u32=0x24;
const WM_COMMAND:u32=0x111;
const WM_HSCROLL:u32=0x114;
const WM_NOTIFY:u32=0x004e;
const WM_SYSCOMMAND:u32=0x112;
const SC_MINIMIZE:usize=0xf020;
const WM_TRAY:u32=0x8000+0x6b;
const ID_TRAY_OPEN:u16=126;
const WM_WORKER:u32=0x8000+0x6a;
const WM_SETFONT:u32=0x30;
const ID_HISTORY_TAB:u16=170;
const ID_SKU_APPROVE:u16=171;
const ID_SKU_REJECT:u16=172;
const ID_LOCK_TAB:u16=173;
const ID_LOCK_UNLOCK:u16=174;
const EM_SETLIMITTEXT:u32=0xc5;
const ID_LOGIN:u16=100;
const ID_CODE:u16=101;
const ID_LOGOUT:u16=102;
const ID_EXIT:u16=103;
const ID_USER:u16=110;
const ID_PASSWORD:u16=111;
const ID_OVERVIEW:u16=120;
const ID_WEB_TAB:u16=121;
const ID_WEB_OPEN:u16=122;
const ID_WEB_CHECK:u16=123;
const ID_WEB_PROTECT:u16=124;
const ID_WEB_STOP:u16=125;
const ID_MANUAL_TAB:u16=130;
const ID_MANUAL_QUERY:u16=131;
const ID_MANUAL_SEARCH:u16=132;
const ID_MANUAL_ROWS:u16=133;
const ID_MANUAL_CONFIRM:u16=134;
const ID_MANUAL_ALL:u16=135;
const ID_SKU_TAB:u16=140;
const ID_SKU_REFRESH:u16=141;
const ID_SKU_RUN:u16=142;
const ID_NETWORK_REFRESH:u16=143;
const ID_PDA_TAB:u16=144;
const ID_ROSTER_REFRESH:u16=193;
const ID_PICKER_KICK:u16=194;
const ID_CALL_CLOSE:u16=195;
const ID_PICKER_CALL:u16=196;
const ID_PICKER_CHAT:u16=197;
const ID_PICKER_MESSAGE:u16=198;
const ID_CALL_RESOLVE:u16=199;
const ID_BULK_PREVIEW:u16=200;
const ID_BULK_PROOF:u16=201;
const ID_REMOTE_ISSUE:u16=202;
const ID_AUTOSTART:u16=203;
const ID_STORAGE_OPEN:u16=204;
const ID_STORAGE_MOVE:u16=205;
const ID_STORAGE_MEASURE:u16=206;
const ID_WEB_REPAIR:u16=207;
const ID_WEB_RESET:u16=208;
const ID_WEB_MONITOR:u16=209;
const ID_THEME_LIGHT:u16=210;
const ID_THEME_AUTO:u16=211;
const ID_THEME_DARK:u16=212;
const ID_USAGE_DETAILS:u16=213;
const ID_PERFORMANCE_TAB:u16=219;
const ID_MANUAL_PREV:u16=220;
const ID_MANUAL_NEXT:u16=221;
const ID_USAGE_EXPORT_MODE:u16=222;
const ID_USAGE_EXPORT:u16=223;
const ID_ROSTER_FILTER_FIRST:u16=240;
const ID_ROSTER_FILTER_LAST:u16=244;
const ID_ROSTER_GROUP:u16=245;
const ID_ROSTER_SEARCH:u16=225;
const ID_BACKGROUND:u16=226;
const ID_NAV_UP:u16=227;
const ID_NAV_DOWN:u16=228;
const ID_EXIT_MENU:u16=229;
const ID_HANDOFF_NAV:u16=230;
const ID_COMPACT_AGENT:u16=231;
const ID_COMPACT_PICK:u16=232;
const ID_COMPACT_RESOURCES:u16=233;
const ID_WEB_TOOLS:u16=234;
const ID_QUICK_NETWORK:u16=235;
const ID_QUICK_LOG:u16=236;
const ID_THEME_TRACK:u16=237;
const ID_THEME_ICONS:u16=238;
const ID_ROSTER_GRID:u16=239;
const ID_SHIFT_TAB:u16=145;
const ID_SHIFT_YES:u16=146;
const ID_SHIFT_NO:u16=147;
const ID_SHIFT_EXTEND:u16=148;
const ID_SHIFT_CANCEL:u16=149;
const ID_SHIFT_EARLY:u16=150;
const ID_HANDOFF_REFRESH:u16=152;
const ID_HANDOFF_SEND:u16=153;
const ID_HANDOFF_ROWS:u16=154;
const ID_VPS_APPROVE:u16=160;
const ID_VPS_DEFER:u16=161;
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
fn tray_data(hwnd:H)->NotifyIconData{
    // All-zero is valid for this C ABI structure (raw pointers and integers).
    let mut data:NotifyIconData=unsafe{std::mem::zeroed()};
    data.size=std::mem::size_of::<NotifyIconData>() as u32;data.window=hwnd;data.id=1;
    data
}
// ID matches the linked RT_GROUP_ICON; LoadIconW returns a shared handle.
fn agent_icon()->H{unsafe{LoadIconW(GetModuleHandleW(ptr::null()),101usize as *const u16)}}
fn tray_icon_data(hwnd:H)->NotifyIconData{
    let mut data=tray_data(hwnd);data.flags=7;data.callback=WM_TRAY;
    data.icon=agent_icon();
    for (out,unit) in data.tip.iter_mut().zip(wide(concat!("SUPRA Inventory Agent Rust ",env!("CARGO_PKG_VERSION")))){*out=unit;}
    data
}
fn tray_add(hwnd:H)->bool{
    let mut data=tray_icon_data(hwnd);
    !data.icon.is_null()&&unsafe{Shell_NotifyIconW(0,&mut data)!=0}
}
fn tray_remove(hwnd:H){let mut data=tray_data(hwnd);unsafe{Shell_NotifyIconW(2,&mut data);}}
fn hide_presentation(hwnd:H){unsafe{ShowWindow(hwnd,0);}}
fn monitor_work_area(hwnd:H)->Option<MonitorInfo>{
    let mut info=MonitorInfo{size:std::mem::size_of::<MonitorInfo>() as u32,monitor:Rect::default(),work:Rect::default(),flags:0};
    let monitor=unsafe{MonitorFromWindow(hwnd,2)};
    if monitor.is_null()||unsafe{GetMonitorInfoW(monitor,&mut info)}==0{None}else{Some(info)}
}
fn restore_presentation(hwnd:H){unsafe{ShowWindow(hwnd,3);SetForegroundWindow(hwnd);}}
fn tray_menu(hwnd:H,support:bool,support_busy:bool,summary:&str)->Option<u16>{
    let mut p=Point::default();
    unsafe{
        if GetCursorPos(&mut p)==0{return None;}
        let menu=CreatePopupMenu();if menu.is_null(){return None;}
        // Snapshot only: opening the tray never starts PDH, a worker or a request.
        let metrics=if summary.is_empty(){"Máy: chưa có mẫu".into()}else{format!("Máy (mẫu gần nhất): {summary}")};
        let ok=AppendMenuW(menu,3,0,wide(&metrics).as_ptr())!=0&&
            AppendMenuW(menu,0,ID_TRAY_OPEN as usize,wide("Mở Agent").as_ptr())!=0&&
            AppendMenuW(menu,0,ID_LOG_OPEN as usize,wide("Mở nhật ký Rust").as_ptr())!=0&&
            AppendMenuW(menu,0,ID_LOG_SEND as usize,wide("Gửi nhật ký").as_ptr())!=0&&
            (!support||AppendMenuW(menu,if support_busy{1}else{0},ID_SUPPORT_LOG as usize,wide("Yêu cầu log toàn hệ thống…").as_ptr())!=0)&&
            AppendMenuW(menu,0,ID_EXIT as usize,wide("Tắt Agent…").as_ptr())!=0;
        SetForegroundWindow(hwnd);
        let id=if ok{TrackPopupMenu(menu,0x0102,p.x,p.y,0,hwnd,ptr::null())}else{0};
        DestroyMenu(menu);PostMessageW(hwnd,0,0,0);
        match id as u16{ID_TRAY_OPEN=>Some(ID_TRAY_OPEN),ID_LOG_OPEN=>Some(ID_LOG_OPEN),ID_LOG_SEND=>Some(ID_LOG_SEND),ID_SUPPORT_LOG if support&&!support_busy=>Some(ID_SUPPORT_LOG),ID_EXIT=>Some(ID_EXIT),_=>None}
    }
}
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
enum Action{Restore,Code(String),Login(String,SecretText),Logout(SecretText),Exit(SecretText),
    OpenWeb,CheckWeb,ProtectWeb,UnlockWeb(SecretText),StopWeb(SecretText),ResetWeb(SecretText),ToggleWebMonitor,StorageMove(PathBuf),StorageMeasure,WebRepair,
    ManualSearch(String),ManualConfirm(Option<(usize,String)>),SkuRefresh,SkuManual(SecretText),NetworkRefresh,NetworkProfiles,NetworkSave(windows_network::Profiles,u64),NetworkTest,Schedule(ScheduleAction),
    HandoffRefresh,HandoffSend(String),RosterRefresh,PickerKick(supra_agent_core::picker_admin::Target),CallClose,CallResolve(supra_agent_core::picker_admin::CallRef),BulkPreview,BulkApply(usize,SecretText),RemoteIssue(supra_agent_core::remote_control::Target,Option<supra_agent_core::remote_control::Action>,SecretText),PickerContact(Vec<supra_agent_core::picker_admin::Target>,supra_agent_core::picker_admin::ContactKind),PickerUnlock(String),VpsDecision(String,Decision),UsageFetch(UsageWindow),UsageExport(supra_agent_core::usage_export::Mode),UsageExportDone(Arc<auth::AuthenticatedSession>,Option<Vec<u8>>),UsageDone(UsageWindow,Arc<auth::AuthenticatedSession>,Option<UsageSnapshot>),UsageCacheDone(Arc<auth::AuthenticatedSession>,Vec<(UsageWindow,UsageSnapshot)>),UpdateCheck,UpdateCancel,UpdateDone(Result<Option<supra_agent_core::windows_update::Prepared>,&'static str>),UpdateApply,LogSend,SupportSend,SupportDone{actor:Arc<auth::AuthenticatedSession>,id:String,retried:bool,result:Result<String,u16>},VisualDiagnostic(HostWindow,VisualProbe),BusinessWake,Shutdown,CrashShutdown}
enum Event{
    Conflict(Sender<bool>),
    WebOpened(HostWindow,bool),
    WebMonitor(Option<bool>),
    WebDomReady(HostWindow),
    BusinessStatus(&'static str),LogStatus(&'static str,bool),
    BusinessRevoked{web_open:bool,cleaned:bool},
    ManualRows(Vec<(String,&'static str)>),
    SkuRows(supra_agent_core::sku_coordinator::DisplayView),SkuReady(bool,bool,bool),SkuProgress(&'static str),SkuBusy(bool),SkuApproval(String,Sender<bool>),
    NetworkStatus(&'static str,bool),NetworkProfiles(Vec<String>,windows_network::Profiles),NetworkSaved(u64,bool),NetworkPermission(Sender<bool>),Observation(Vec<supra_agent_core::picker_admin::Row>),Schedule(ScheduleView),History(HistoryView),
    PickerLocks(Vec<supra_agent_core::rate_wire::LockView>,bool),
    RosterBusy(bool),PickerKickBusy(bool),RosterNotice(String),CallCloseResult(String),OwnCalls(Vec<supra_agent_core::picker_admin::CallRef>),BulkPreview(usize),
    VpsNotice(Option<Notice>),VpsResult(String,bool,&'static str),
    HandoffChoices(Vec<(String,String)>),HandoffStatus(&'static str),
    UsageExportResult(Option<String>,&'static str),
    UsageBusy(bool),UsageResult(UsageWindow,Option<UsageSnapshot>,&'static str),UsageRestored(Vec<(UsageWindow,UsageSnapshot)>),
    SupportResult(Option<String>,&'static str),
    StorageMeasureBusy,StorageMeasured(Option<String>,bool),
    UpdateStatus(&'static str),UpdateProgress(u8,bool),UpdateReady(String,bool,String,bool),UpdateApplied{close:bool,web_open:bool,status:&'static str},
    Finished{authenticated:bool,user:Option<String>,status:&'static str,close:bool,web_open:bool,web_locked:bool},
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
        Error::BrowserUnavailable=>"Web Agent chưa khả dụng hoặc chưa xác minh được kết nối.",
        Error::BrowserStopUnverified=>"Chưa xác minh Web Agent đã dừng. Phiên được giữ nguyên.",
        Error::Shared(supra_agent_core::session_lifecycle::Error::Cancelled)=>"Đã hủy thay thế phiên Agent.",
        Error::Shared(supra_agent_core::session_lifecycle::Error::Conflict)=>"Tài khoản đang được Agent khác sử dụng.",
        _=>"Không xác minh được phiên Agent. Kiểm tra tài khoản hoặc kết nối.",
    }
}
fn stop_retaining_on_error<T,E>(slot:&mut Option<T>,stop:impl FnOnce(&mut T)->Result<(),E>)->Result<(),E>{
    if let Some(value)=slot.as_mut(){stop(value)?;}
    *slot=None;Ok(())
}
fn stop_web(web:&mut Option<WebSession>)->Result<(),Error>{
    stop_retaining_on_error(web,WebSession::stop)
}
#[cfg(test)]
mod stop_tests{
    use super::stop_retaining_on_error;
    #[test]fn unsuccessful_stop_retains_ownership_and_requires_retry(){
        let mut slot=Some(0u8);
        assert_eq!(stop_retaining_on_error(&mut slot,|n|{*n+=1;Err("unverified")}),Err("unverified"));
        assert_eq!(slot,Some(1));
        assert_eq!(stop_retaining_on_error(&mut slot,|n|{assert_eq!(*n,1);Ok::<(),&str>(())}),Ok(()));
        assert_eq!(slot,None);
    }
}
fn manual_text(status:&str)->&str{
    match status{
        "READY"=>"Sẵn sàng xác nhận",
        "CONFIRMED"=>"Đã xác nhận thành công",
        "ALREADY_CONFIRMED"=>"Đã xác nhận trước đó",
        "PICKLIST_NOT_READY"=>"PickList chưa khả dụng để xác nhận",
        "WMS_CONFIRM_ACTION_UNAVAILABLE"=>"Nút xác nhận trên WMS chưa khả dụng",
        "WMS_CONFIRM_RESPONSE_MISSING"|"CONFIRM_IN_PROGRESS_OR_UNCERTAIN"=>"Chưa xác minh được kết quả; tìm lại trước khi thao tác",
        "WMS_CONFIRM_ERROR_AFTER_CLICK"=>"WMS phản hồi lỗi sau khi xác nhận",
        "CONFIRM_REJECTED"=>"Supra từ chối xác nhận",
        "CONFIRM_CONFLICT"=>"Xung đột trạng thái PickList",
        "SESSION_EXPIRED"|"WEB_CONFIRM_REQUIRED"=>"Web Confirm chưa sẵn sàng",
        "FORBIDDEN"=>"Supra từ chối quyền xác nhận",
        "PROXY_BLOCK"|"PROXY_AUTH_REQUIRED"|"TRANSPORT_FAIL"=>"Kết nối Supra đang gián đoạn",
        "RATE_LIMITED"=>"Hệ thống đang giới hạn yêu cầu",
        "SERVER_ERROR"=>"Supra đang lỗi máy chủ",
        "WMS_SESSION_REQUIRED"=>"Web Confirm hoặc phiên Agent chưa sẵn sàng",
        "NOT_FOUND"=>"Không tìm thấy PickList",
        "AMBIGUOUS_PICKLIST"=>"Có nhiều PickList trùng số đuôi",
        "EXACT_CODE_NOT_RESOLVED"=>"PickList đã thay đổi; cần tìm lại",
        other=>other,
    }
}
fn manual_rows_confirm(runtime:&mut SessionRuntime<'_>,web:&mut Option<WebSession>,
    rows:&mut [(String,&'static str)],index:Option<usize>)->Result<(),Error>{
    if rows.is_empty()||rows.len()>50||index.is_some_and(|n|n>=rows.len())||index.is_none()&&rows.len()<2{
        return Err(Error::BrowserUnavailable);
    }
    let w=web.as_mut().ok_or(Error::BrowserUnavailable)?;
    for (n,(code,status)) in rows.iter_mut().enumerate(){
        if index.is_some_and(|i|i!=n)||*status!="READY"{continue;}
        // Serial worker owns the current displayed selection. Keep every
        // earlier result even if a later request loses the session.
        match w.manual_confirm(runtime,std::slice::from_ref(code)){
            Ok(result)=>*status=result.first().map(|(_,s)|*s).unwrap_or("WMS_CONFIRM_RESPONSE_MISSING"),
            Err(e)=>{*status="WMS_SESSION_REQUIRED";return Err(e);}
        }
    }
    Ok(())
}
// E518 Owner-authorized runtime activation in the initial Rust candidate.
// Unsigned PR CI still has no protected build configuration. Distribution
// requires exact-source hosted acceptance, protected merge and signed gates.
const RELEASE_PARITY_READY:bool=false;

// Only the private offline smoke owns IsolatedSmoke. It has an in-memory
// command receiver, never SessionRuntime, provider credentials or a worker.
// This admission is deliberately UI-only; the live worker and release gate
// still require the exact compile-time release parity flag.
#[derive(Clone,Copy)]
enum UiAdmission{Live,IsolatedSmoke}

fn sku_error(error:&supra_agent_core::sku_publish::Error)->&'static str{
    use supra_agent_core::sku_publish::Error::*;
    match error{
        WorkerTransport|WorkerHttp(502|503|504)=>"Không kết nối được máy chủ cập nhật SKU. Vui lòng kiểm tra mạng.",
        WorkerHttp(403|409)=>"Máy chủ không chấp nhận quyền cập nhật hoặc đang có lượt xử lý khác. Vui lòng kiểm tra nhật ký.",
        WorkerHttp(_)=>"Chưa kết nối hoặc đọc được dữ liệu từ hệ thống.",
        InvalidWorkbook=>"Dữ liệu Excel WMS không hợp lệ.",
        ApprovalRequired=>"Chưa xác nhận cách xử lý dữ liệu SKU bị trùng hoặc mâu thuẫn.",
        PublishUncertain|DoneReadbackFailed|ReceiptMissing|FingerprintMismatch=>"Chưa xác minh được biên nhận hoàn thành.",
        _=>"Chưa đủ quyền, phiên hoặc điều kiện cập nhật SKU."
    }
}
fn sku_metrics(w:&supra_agent_core::sku_workbook::Workbook)->String{
    format!("Từ WMS: {} dòng · {} SKU · LTA {} · Shelving {} · Chưa xác định {} · Danh sách tải gần nhất trên máy này (không phải số lượng tồn kho).",
        w.source_rows,w.items.len(),w.items.iter().filter(|x|x.area=="LTA").count(),
        w.items.iter().filter(|x|x.area=="SHELVING").count(),w.items.iter().filter(|x|x.area=="UNKNOWN").count())
}
fn sku_approval(tx:&Sender<Event>,window:usize,message:&str,interrupted:impl Fn()->bool)->bool{
    let (reply,answer)=mpsc::channel();
    if !notify(tx,window,Event::SkuApproval(message.into(),reply)){return false;}
    let deadline=Instant::now()+Duration::from_secs(180);
    loop{
        if interrupted()||Instant::now()>=deadline{return false;}
        match answer.recv_timeout(Duration::from_millis(200)){Ok(v)=>return v&&!interrupted(),Err(RecvTimeoutError::Timeout)=>{},Err(_)=>return false}
    }
}

fn network_permission(tx:&Sender<Event>,window:usize,still:impl Fn()->bool)->bool{
    let (reply,answer)=mpsc::channel();
    if !notify(tx,window,Event::NetworkPermission(reply)){return false;}
    let deadline=Instant::now()+Duration::from_secs(70);
    loop{
        if !still()||Instant::now()>=deadline{return false;}
        match answer.recv_timeout(Duration::from_millis(200)){Ok(v)=>return v&&still(),Err(RecvTimeoutError::Timeout)=>{},Err(_)=>return false}
    }
}
fn generation()->String{windows_session::fresh_guid().unwrap_or_default()}
fn local_proof(ready:bool,owned:bool,urgent:bool)->Local{
    // Calls outside the serialized HA cycle cannot grant safe handoff.
    Local{now:usage_guard::now_ms(),wms_ready:ready,owned_browser:owned,
        urgent_wms_failure:urgent,safe_handoff:false}
}
fn native_handoff_idle(window:usize,busy:&AtomicBool)->bool{
    if window==0||busy.load(Ordering::Acquire){return false;}
    // Read the actual main GUI thread without synchronous cross-thread
    // window messages. Unknown focus, modal/menu/capture and text entry
    // fail closed, including while an operator is typing a password.
    let hwnd=window as H;
    let tid=unsafe{GetWindowThreadProcessId(hwnd,ptr::null_mut())};
    if tid==0{return false;}
    let mut info:GuiThreadInfo=unsafe{std::mem::zeroed()};
    info.size=std::mem::size_of::<GuiThreadInfo>() as u32;
    if unsafe{GetGUIThreadInfo(tid,&mut info)}==0{return false;}
    if info.flags&0x1e!=0||!info.capture.is_null()||
        (!info.active.is_null()&&info.active!=hwnd){return false;}
    if !info.focus.is_null(){
        let mut class=[0u16;64];
        let n=unsafe{GetClassNameW(info.focus,class.as_mut_ptr(),class.len() as i32)};
        if n<=0||n as usize>=class.len()-1{return false;}
        let name=String::from_utf16_lossy(&class[..n as usize]).to_ascii_lowercase();
        if name=="edit"||name.starts_with("richedit"){return false;}
    }
    !busy.load(Ordering::Acquire)
}
fn safe_serial_handoff(primary:bool,protected_or_absent:bool,pending:bool,network_epoch:bool,local_wake:bool,ui_idle:bool)->bool{
    primary&&protected_or_absent&&!pending&&network_epoch&&!local_wake&&ui_idle
}

type SkuError=supra_agent_core::sku_publish::Error;
type SkuPermit=supra_agent_core::windows_runtime::SkuPermit;
type SkuSide=supra_agent_core::windows_browser_runtime::SkuSide;
type SkuSchedule=supra_agent_core::sku_coordinator::Runtime;
#[derive(Clone)]
struct SkuGate{permit:Arc<Mutex<Option<SkuPermit>>>,cancel:Arc<AtomicBool>,
    continuation:Arc<Mutex<Option<SkuPermit>>>,
    reservation:Arc<Mutex<Option<supra_agent_core::sku_coordinator::ReservedJob>>>,
    actor:(String,String,String),
    epoch:(Arc<AtomicU64>,Arc<AtomicU64>),generation:String,read_only:bool,
    route:Arc<AtomicU64>,restore:Arc<Mutex<Option<String>>>}
impl SkuGate{
    fn route_phase(&self)->u64{self.route.load(Ordering::Acquire)}
    fn route_active(&self)->bool{self.route_phase()!=0}
    fn same_epoch(&self)->bool{self.epoch.0.load(Ordering::Acquire)==self.epoch.1.load(Ordering::Acquire)}
    fn route_phase_set(&self,phase:u64){
        if let Ok(mut p)=self.permit.lock(){*p=None;}
        if let Ok(mut p)=self.continuation.lock(){*p=None;}
        self.route.store(phase,Ordering::Release);
    }
    fn current(&self,cleanup:bool)->Option<SkuPermit>{
        if !self.same_epoch()||matches!(self.route_phase(),1|3|4){return None;}
        if !cleanup&&self.cancel.load(Ordering::Acquire){return None;}
        let p=self.permit.lock().ok()?.clone()?;
        let now=usage_guard::now_ms();
        if p.session.expires_at_ms<=now{return None;}
        if !self.read_only&&!cleanup&&(p.generation!=self.generation||p.until<=now||(p.pending)()){
            return None;
        }
        Some(p)
    }
    fn still(&self)->bool{self.current(false).is_some()}
    fn job_current(&self,cleanup:bool)->Option<SkuPermit>{
        if !self.same_epoch()||matches!(self.route_phase(),1|3|4)||(!cleanup&&self.cancel.load(Ordering::Acquire)){return None;}
        if !self.reservation.lock().ok()?.as_ref()?.active(Instant::now()){return None;}
        let p=self.current(cleanup).or_else(||self.continuation.lock().ok()?.clone())?;
        if p.session.firebase_uid!=self.actor.0||p.session.app_user_id!=self.actor.1||p.instance!=self.actor.2||
            p.session.expires_at_ms<=usage_guard::now_ms()||(!cleanup&&(p.pending)()){return None;}
        Some(p)
    }
    fn job_still(&self)->bool{
        let reserved=self.reservation.lock().map(|r|r.is_some()).unwrap_or(true);
        if reserved{self.job_current(false).is_some()}else{self.still()}
    }
}
struct LaneProof{gate:SkuGate,cleanup:bool,verified:bool,job:bool}
impl supra_agent_core::sku_worker::SessionProof for LaneProof{
    fn prepare(&mut self,g:Option<&str>)->Result<String,SkuError>{
        use supra_agent_core::{firestore_session::FirestoreStore,session_lifecycle,windows_http::WindowsSessionTransport};
        let p=if self.job{self.gate.job_current(self.cleanup)}else{self.gate.current(self.cleanup)}.ok_or(SkuError::WorkerRejected)?;
        if g.is_some_and(|g|g!=self.gate.generation||g!=p.generation){return Err(SkuError::WorkerRejected);}
        if !self.verified||g.is_some()||self.cleanup||self.job&&p.generation!=self.gate.generation{
            session_lifecycle::require_current(&mut FirestoreStore::new(WindowsSessionTransport),&p.session,&p.instance).map_err(|_|SkuError::WorkerRejected)?;
            self.verified=true;
        }
        let fresh=if self.job{self.gate.job_current(self.cleanup)}else{self.gate.current(self.cleanup)}.ok_or(SkuError::WorkerRejected)?;
        if fresh.session.firebase_uid!=p.session.firebase_uid||fresh.session.app_user_id!=p.session.app_user_id{return Err(SkuError::WorkerRejected);}
        Ok(fresh.session.id_token.clone())
    }
}
struct LaneClient{sup:supra_agent_core::sku_worker::Client<supra_agent_core::windows_http::WindowsSkuWire,LaneProof>}
impl supra_agent_core::sku_publish::Worker for LaneClient{
    fn send(&mut self,op:&'static str,data:&serde_json::Value)->Result<serde_json::Value,SkuError>{
        use supra_agent_core::sku_publish::Worker;
        let started=Instant::now();
        let gate=self.sup.proof.gate.clone();
        let reserved=gate.reservation.lock().map_err(|_|SkuError::WorkerRejected)?.as_ref().map(|r|r.permits(op,data,started));
        let job=matches!(op,"claim"|"stage"|"preview"|"publish"|"abort")||op=="status"&&reserved.is_some();
        if job&&reserved!=Some(true){return Err(SkuError::InvalidGrant);}
        self.sup.proof.cleanup=matches!(op,"abort"|"status");
        self.sup.proof.job=job;
        let reply=self.sup.send(op,data)?;
        if op=="reserve"{
            let r=supra_agent_core::sku_coordinator::ReservedJob::from_reply(data,&reply,started).ok_or(SkuError::InvalidGrant)?;
            let mut slot=gate.reservation.lock().map_err(|_|SkuError::WorkerRejected)?;
            if slot.is_some(){return Err(SkuError::InvalidGrant);}
            *slot=Some(r);
        }else if op=="claim"{
            if let Some(r)=gate.reservation.lock().map_err(|_|SkuError::WorkerRejected)?.as_mut(){r.renew_claim(&reply,started);}
        }
        Ok(reply)
    }
}
// Piggyback only a verified Worker schedule's legacy DONE projection on the
// existing SKU lane. No independent task or timer and no extra Worker query.
fn publish_sku_view(schedule:&mut SkuSchedule,cache:&mut Option<supra_agent_core::sku_coordinator::TerminalSnapshot>,
    view:&supra_agent_core::sku_coordinator::ScheduleView,work:&SkuGate){
    use supra_agent_core::{sku_coordinator as sku,firestore_session::FirestoreStore,session_lifecycle,windows_http::WindowsSessionTransport};
    let Some(raw)=view.terminal.as_deref().filter(|r|schedule.terminal_due(r))else{return;};
    let Some(p)=work.current(false)else{return;};
    let mut store=FirestoreStore::new(WindowsSessionTransport);
    let result=sku::publish_terminal(&mut WindowsSessionTransport,&p.session.gate_session(),cache,raw,usage_guard::now_ms,||{
        let Some(fresh)=work.current(false)else{return false;};
        if fresh.session.firebase_uid!=p.session.firebase_uid||fresh.session.app_user_id!=p.session.app_user_id||
            fresh.instance!=p.instance||p.session.expires_at_ms<=usage_guard::now_ms(){return false;}
        session_lifecycle::require_current(&mut store,&fresh.session,&fresh.instance).is_ok()&&work.still()
    });
    if result.is_ok(){schedule.terminal_sent(raw);}
}
struct SideRequest{reply:Sender<Result<SkuSide,SkuError>>,started:bool,deadline:Instant}
struct SkuOutput{schedule:SkuSchedule,lines:Option<supra_agent_core::sku_coordinator::DisplayView>,metrics:Option<String>,message:&'static str}
struct SkuTask{gate:SkuGate,open:Receiver<SideRequest>,pending:Option<SideRequest>,join:Option<thread::JoinHandle<SkuOutput>>}
impl SkuTask{
    fn launch(mut schedule:SkuSchedule,permit:SkuPermit,epoch:(Arc<AtomicU64>,u64),manual:Option<SecretText>,read_only:bool,
        profiles:Option<windows_network::Profiles>,test_route:bool,data:PathBuf,
        mut terminal_cache:Option<supra_agent_core::sku_coordinator::TerminalSnapshot>,tx:Sender<Event>,window:usize,wake:Arc<dyn Fn()+Send+Sync>)->io::Result<Self>{
        let gate=SkuGate{generation:permit.generation.clone(),actor:(permit.session.firebase_uid.clone(),permit.session.app_user_id.clone(),permit.instance.clone()),
            continuation:Arc::new(Mutex::new(None)),reservation:Arc::new(Mutex::new(None)),permit:Arc::new(Mutex::new(Some(permit))),cancel:Arc::new(AtomicBool::new(false)),
            epoch:(epoch.0,Arc::new(AtomicU64::new(epoch.1))),read_only,route:Arc::new(AtomicU64::new(0)),restore:Arc::new(Mutex::new(None))};
        let (open_send,open)=mpsc::channel();let work=gate.clone();
        let join=thread::Builder::new().name("supra-sku-lane".into()).spawn(move||{
            use supra_agent_core::sku_coordinator as sku;
            let mut lines=None;let mut metrics=None;let mut message="";
            let progress=|s|{if manual.is_some(){let _=notify(&tx,window,Event::SkuProgress(s));}};
            let mut client=LaneClient{sup:supra_agent_core::sku_worker::Client{wire:supra_agent_core::windows_http::WindowsSkuWire,
                proof:LaneProof{gate:work.clone(),cleanup:false,verified:false,job:false}}};
            let now=usage_guard::now_ms();
            let mut route_scope=None;
            let export=||->Result<supra_agent_core::sku_workbook::Workbook,SkuError>{
                if !work.job_still(){return Err(SkuError::WorkerRejected);}
                let (reply,answer)=mpsc::channel();let deadline=Instant::now()+Duration::from_secs(105);
                open_send.send(SideRequest{reply,started:false,deadline}).map_err(|_|SkuError::WorkerRejected)?;wake();
                let side=loop{
                    if !work.job_still()||Instant::now()>=deadline{return Err(SkuError::WorkerRejected);}
                    match answer.recv_timeout(Duration::from_millis(150)){Ok(r)=>break r?,Err(RecvTimeoutError::Timeout)=>{},Err(_)=>return Err(SkuError::WorkerRejected)}
                };
                side.export_until(deadline,||work.job_still())
            };
            let result=(||->Result<(),SkuError>{
                let p=work.current(false).ok_or(SkuError::WorkerRejected)?;
                let day=if manual.is_some(){sku::manual_day(now)?}else{sku::day(now)?};
                // v195 exports the WMS workbook on Office BEFORE switching.
                // No staging/authorization occurs before the new route and
                // exact shared session/generation lease are verified.
                let office_workbook=if let Some(profiles)=profiles.as_ref(){
                    if !profiles.has_fallback()&&!windows_network::worker_ready(&p.session.id_token){return Err(SkuError::WorkerTransport);}
                    progress("Đang tải danh sách SKU từ WMS…");
                    let workbook=if test_route{None}else{Some(export()?)};
                    let route=windows_network::WorkerRoute::open(profiles,&p.session.id_token,work.restore.clone(),&data,
                        ||if work.route_active(){!work.cancel.load(Ordering::Acquire)&&!(p.pending)()&&p.session.expires_at_ms>usage_guard::now_ms()}else{work.still()},
                        ||network_permission(&tx,window,||work.still()),
                        ||{work.route_phase_set(1);wake();
                            let deadline=Instant::now()+Duration::from_secs(30);
                            loop{
                                if work.cancel.load(Ordering::Acquire)||!work.same_epoch()||Instant::now()>=deadline{return false;}
                                if work.route_phase()==4{return true;}
                                thread::sleep(Duration::from_millis(150));
                            }}).map_err(|_|SkuError::WorkerTransport)?;
                    let switched=route.switched();route_scope=Some(route);
                    if switched{
                        let deadline=Instant::now()+Duration::from_secs(10);
                        while work.same_epoch(){
                            if work.cancel.load(Ordering::Acquire)||Instant::now()>=deadline{return Err(SkuError::WorkerRejected);}
                            thread::sleep(Duration::from_millis(150));
                        }
                        let epoch=work.epoch.0.load(Ordering::Acquire);
                        if !route_scope.as_ref().is_some_and(|r|r.verify(&p.session.id_token))||work.epoch.0.load(Ordering::Acquire)!=epoch{
                            return Err(SkuError::WorkerTransport);
                        }
                        work.epoch.1.store(epoch,Ordering::Release);
                        work.route.store(2,Ordering::Release);wake();
                        let deadline=Instant::now()+Duration::from_secs(30);
                        while !work.still(){
                            if work.cancel.load(Ordering::Acquire)||!work.same_epoch()||Instant::now()>=deadline{return Err(SkuError::WorkerRejected);}
                            thread::sleep(Duration::from_millis(150));
                        }
                    }
                    workbook
                }else{None};
                if test_route{
                    let current=work.current(false).ok_or(SkuError::WorkerRejected)?;
                    if !windows_network::worker_ready(&current.session.id_token){return Err(SkuError::WorkerTransport);}
                    message="Đã xác minh kết nối Worker.";return Ok(());
                }
                if read_only{
                    let v=sku::load(&mut client,&day)?;
                    publish_sku_view(&mut schedule,&mut terminal_cache,&v,&work);
                    lines=Some(v.display);message=schedule.auto_error().unwrap_or("");return Ok(());
                }
                let g=&work.generation;let instance=&p.instance;
                let slot=if let Some(proof)=manual.as_ref(){
                    progress("Đang xác minh yêu cầu cập nhật SKU…");
                    sku::manual_slot(&mut client,&day,instance,g,&generation(),&proof.0)?
                }else{
                    let v=sku::load(&mut client,&day)?;
                    publish_sku_view(&mut schedule,&mut terminal_cache,&v,&work);lines=Some(v.display);
                    let Some(slot)=schedule.select(&v.slots,&day,now)else{message=schedule.auto_error().unwrap_or("");return Ok(());};slot
                };
                progress("Đang giữ lượt cập nhật và chuẩn bị danh sách SKU…");
                let workbook=sku::run_job(&mut client,&day,&slot,instance,g,||{
                    if !work.job_still(){return Err(SkuError::WorkerRejected);}
                    progress("Đang tải và kiểm tra danh sách SKU từ WMS…");
                    let result=match office_workbook{Some(w)=>Ok(w),None=>export()};
                    if result.is_ok(){progress("Đang gửi danh sách và đối chiếu biên nhận Worker…");}result
                },|m|{progress("Đang chờ xác nhận cập nhật SKU…");let approved=sku_approval(&tx,window,m,||!work.job_still());if approved{progress("Đang lưu và xác minh danh sách SKU…");}approved})?;
                metrics=Some(sku_metrics(&workbook));schedule.defer(usage_guard::now_ms(),sku::AFTER_DONE_RECHECK_MS);
                if manual.is_none(){schedule.remember_auto_error(None);}
                if work.still(){if let Ok(v)=sku::load(&mut client,&day){
                    publish_sku_view(&mut schedule,&mut terminal_cache,&v,&work);lines=Some(v.display);
                }}
                message="Đã cập nhật SKU và xác minh dữ liệu lưu trên hệ thống.";Ok(())
            })();
            if let Err(e)=result{
                if !read_only&&!test_route{schedule.defer(usage_guard::now_ms(),sku::ATTEMPT_COOLDOWN_MS);}
                message=sku_error(&e);
                if !read_only&&!test_route&&manual.is_none(){schedule.remember_auto_error(Some(message));}
            }
            if let Some(route)=route_scope{
                if route.switched(){work.route_phase_set(3);wake();}
                if route.finish().is_err(){message="Chưa khôi phục được Wi-Fi ban đầu. Tạm dừng WMS và kiểm tra mạng.";}
            }
            if work.restore.lock().is_ok_and(|r|r.is_some()){message="Chưa khôi phục được Wi-Fi ban đầu. Tạm dừng WMS và kiểm tra mạng.";}
            let out=SkuOutput{schedule,lines,metrics,message};wake();out
        })?;
        Ok(Self{gate,open,pending:None,join:Some(join)})
    }
    fn cancel(&self){self.gate.cancel.store(true,Ordering::Release);}
    fn update(&self,permit:Option<SkuPermit>,continuation:Option<SkuPermit>){
        let permit=permit.filter(|p|self.gate.read_only||p.generation==self.gate.generation);
        if permit.is_none()&&continuation.is_none(){self.cancel();}
        if let Ok(mut slot)=self.gate.continuation.lock(){*slot=continuation;}
        if let Ok(mut slot)=self.gate.permit.lock(){*slot=permit;}
    }
    fn update_route(&self,permit:Option<SkuPermit>,continuation:Option<SkuPermit>,lost:bool){
        if lost&&continuation.is_none()||self.gate.route_phase()==2&&!self.gate.same_epoch(){self.cancel();}
        if let Ok(mut slot)=self.gate.continuation.lock(){*slot=continuation;}
        if let Ok(mut slot)=self.gate.permit.lock(){*slot=permit;}
    }
    fn serve_side(&mut self,web:&mut Option<WebSession>){
        if self.pending.is_none(){self.pending=self.open.try_recv().ok();}
        let Some(mut r)=self.pending.take()else{return;};
        if !self.gate.job_still()||Instant::now()>=r.deadline{
            if r.started{if let Some(w)=web.as_mut(){let _=w.close_sku_side();}}
            let _=r.reply.send(Err(SkuError::WorkerRejected));return;
        }
        let Some(w)=web.as_mut()else{let _=r.reply.send(Err(SkuError::WorkerRejected));return;};
        if !r.started{if let Err(e)=w.begin_sku_side(){let _=r.reply.send(Err(e));return;}r.started=true;}
        match w.attach_sku_side(){Ok(side)=>{let _=r.reply.send(Ok(side));},Err(_)=>self.pending=Some(r)}
    }
    fn finished(&self)->bool{self.join.as_ref().is_some_and(|j|j.is_finished())}
    fn finish(mut self)->Option<SkuOutput>{self.join.take()?.join().ok()}
}
impl Drop for SkuTask{fn drop(&mut self){self.cancel();self.pending=None;if let Some(j)=self.join.take(){let _=j.join();}}}

struct ApplicationBusiness{
    owner:Option<NativeBusiness>,network:Option<windows_network::Runtime>,network_attempted:bool,
    network_display:Option<(&'static str,bool)>,observation:Vec<supra_agent_core::picker_admin::Row>,own_calls:Vec<supra_agent_core::picker_admin::CallRef>,remote_permit:Option<supra_agent_core::remote_control::Permit>,roster_busy:bool,shift:ScheduleView,history_revision:Option<u64>,lock_revision:Option<u64>,lock_display:Vec<supra_agent_core::rate_wire::LockView>,lock_busy:bool,next_lock:Instant,
    next_ha:Instant,next_browser:Instant,next_open:Instant,next_start:Instant,
    suppressed:bool,storage_hold:bool,was_ready:bool,last_status:Option<&'static str>,
    sku:supra_agent_core::sku_coordinator::Runtime,sku_lines:supra_agent_core::sku_coordinator::DisplayView,sku_metrics:Option<String>,sku_shared_rows:Option<supra_agent_core::sku_coordinator::DisplayView>,sku_ready:bool,sku_primary:bool,sku_web_ready:bool,sku_task:Option<SkuTask>,
    consent:Option<Notice>,restore_target:Option<String>,
}
impl ApplicationBusiness{
    fn new()->Self{let now=Instant::now();Self{owner:None,network:None,network_attempted:false,network_display:None,observation:Vec::new(),own_calls:vec![],remote_permit:None,roster_busy:false,shift:Default::default(),history_revision:None,lock_revision:None,lock_display:vec![],lock_busy:false,next_lock:now,next_ha:now,next_browser:now,
        next_open:now,next_start:now,suppressed:false,storage_hold:false,was_ready:false,last_status:None,
        sku:Default::default(),sku_lines:Default::default(),sku_metrics:None,sku_shared_rows:None,sku_ready:false,sku_primary:false,sku_web_ready:false,sku_task:None,consent:None,restore_target:None}}
    fn new_session(&mut self){self.stop_sku();self.network=None;self.network_attempted=false;self.network_display=None;self.observation.clear();self.own_calls.clear();self.remote_permit=None;self.roster_busy=false;self.shift=Default::default();self.history_revision=None;self.lock_revision=None;self.lock_display.clear();self.lock_busy=false;self.suppressed=false;self.was_ready=false;self.next_start=Instant::now();
        self.next_open=Instant::now();self.next_browser=Instant::now();self.next_ha=Instant::now();
        self.sku=Default::default();self.sku_lines=Default::default();self.sku_metrics=None;self.sku_shared_rows=None;self.sku_ready=false;self.sku_primary=false;self.sku_web_ready=false;self.consent=None;}
    fn stop(&mut self,runtime:&mut SessionRuntime<'_>)->Result<(),Error>{
        self.stop_sku();self.network=None;self.network_attempted=false;
        stop_retaining_on_error(&mut self.owner,|b|runtime.stop_business(b,generation))
    }
    fn revoke_local(&mut self){self.stop_sku();self.network=None;self.network_attempted=false;self.network_display=None;self.observation.clear();self.own_calls.clear();self.remote_permit=None;self.roster_busy=false;self.shift=Default::default();self.history_revision=None;self.lock_revision=None;self.lock_display.clear();self.lock_busy=false;self.owner=None;self.was_ready=false;self.last_status=None;self.sku=Default::default();self.sku_lines=Default::default();self.sku_metrics=None;self.sku_shared_rows=None;self.sku_ready=false;self.sku_primary=false;self.sku_web_ready=false;self.consent=None;}
    fn route_blocked(&self)->bool{self.storage_hold||self.restore_target.is_some()||self.sku_task.as_ref().is_some_and(|t|t.gate.route_active())}
    fn stop_sku(&mut self){
        if let Some(task)=self.sku_task.take(){
            let restore=task.gate.restore.clone();drop(task);
            if let Ok(target)=restore.lock(){if target.is_some(){self.restore_target=target.clone();}};
        }
    }
    fn status(&mut self,tx:&Sender<Event>,window:usize,status:&'static str){
        if self.last_status!=Some(status){self.last_status=Some(status);let _=notify(tx,window,Event::BusinessStatus(status));}
    }
    fn changed_browser(&mut self){
        let now=Instant::now();self.next_browser=now;self.next_ha=now;
        if let Some(b)=self.owner.as_mut(){b.request_role_refresh();}
    }
    fn network_refresh(&mut self,data:&std::path::Path){
        // Readback may clear a durable record, but no repair path changes
        // Wi-Fi automatically after process loss.
        if self.restore_target.is_some()&&self.sku_task.is_none()&&windows_network::verify_pending_restore(data).unwrap_or(false){
            self.restore_target=None;self.changed_browser();
        }
        if let Some(n)=self.network.as_mut(){n.request_refresh();}else{self.network_attempted=false;}
    }
    fn tick(&mut self,runtime:&mut SessionRuntime<'_>,web:&mut Option<WebSession>,tx:&Sender<Event>,window:usize,
        wake:Arc<dyn Fn()+Send+Sync>,signal:&AtomicBool,ui_busy:&AtomicBool,log:&Log)->Result<(),Error>{
        if !RELEASE_PARITY_READY||runtime.session().is_none(){return Ok(());}
        if self.storage_hold{
            self.status(tx,window,"Tạm dừng nghiệp vụ: chưa xác minh được nơi lưu hoặc phiên Web Agent. Kiểm tra và khởi động lại Agent.");
            return Ok(());
        }
        if self.owner.as_ref().is_some_and(NativeBusiness::stopping){return Ok(());}
        if self.owner.is_none(){
            if Instant::now()<self.next_start{return Ok(());}
            self.next_start=Instant::now()+Duration::from_secs(5);
            self.owner=Some(runtime.start_business()?);
            self.changed_browser();
        }
        if !self.network_attempted{
            self.network_attempted=true;self.network=windows_network::Runtime::start_with_cache(wake.clone(),Some(runtime.usage_cache_dir().to_path_buf())).ok();
        }
        if let Some(n)=self.network.as_mut(){
            if n.observe_epoch(){
                if let Some(task)=self.sku_task.as_ref(){
                    if !task.gate.route_active()||task.gate.route_phase()==2&&!task.gate.same_epoch(){task.cancel();}
                    else{task.update_route(None,None,false);}
                }
                if let Some(b)=self.owner.as_mut(){b.network_transition()?;}
                self.next_ha=Instant::now();self.next_browser=Instant::now();
                self.sku.reset_wake();
            }
            n.reap();
            if n.needs_probe(){let session=runtime.network_session()?;let _=n.begin(session);}
        }
        let mode=self.network.as_ref().map_or(Mode::Unknown,|n|n.mode());
        let working=self.network.as_ref().is_some_and(|n|n.working());
        let display=(self.network.as_ref().map_or(Mode::Unknown.text(),|n|n.display_text()),working);
        if self.network_display!=Some(display){
            self.network_display=Some(display);log.record(LogCode::NetworkTransition,1);let _=notify(tx,window,Event::NetworkStatus(display.0,display.1));
        }
        let epoch=self.network.as_ref().map(|n|n.epoch());
        let same_epoch=||epoch.as_ref().is_none_or(|(e,v)|e.load(Ordering::Acquire)==*v);
        // v195 ReconcileOperationalReadiness keeps authenticated ingress
        // alive even while the managed browser is preparing or stopped.
        let route_blocked=self.route_blocked();
        if !route_blocked&&web.is_none()&&!self.suppressed&&Instant::now()>=self.next_open{
            self.next_open=Instant::now()+Duration::from_secs(60);
            match WebSession::open(runtime){
                Ok(w)=>{
                    let shown=w.window();*web=Some(w);
                    if !notify(tx,window,Event::WebOpened(shown,false)){return Err(Error::BrowserUnavailable);}
                    self.changed_browser();
                },
                Err(e) if definitive(&e)=>return Err(e),
                Err(_)=>{},
            }
        }
        // Only consume a fresh DOM sample, never replay the pre-Search
        // populated view after a just-detected degraded Confirm.
        if route_blocked||web.as_ref().is_none_or(|w|!w.protected()){
            if let Some(b)=self.owner.as_mut(){b.observe_confirm_view(None);}
        }else if Instant::now()>=self.next_browser{
            self.next_browser=Instant::now()+Duration::from_secs(1);
            if let Some(w)=web.as_mut(){w.refresh_business_readiness();}
            if let Some(b)=self.owner.as_mut(){b.observe_confirm_view(web.as_ref().and_then(WebSession::health_view));}
        }
        let degraded=self.owner.as_ref().is_some_and(NativeBusiness::confirm_degraded);
        let ready=!route_blocked&&!degraded&&web.as_ref().is_some_and(WebSession::operational_ready);
        let owned=web.as_ref().is_some_and(WebSession::protected);
        let urgent=!route_blocked&&self.was_ready&&!ready;
        if ready!=self.was_ready{self.was_ready=ready;self.changed_browser();}
        let sku_active=self.sku_task.as_ref().is_some_and(|t|!t.gate.read_only);
        let b=self.owner.as_mut().ok_or(Error::NotAuthenticated)?;
        if let Some((id,result))=b.reap_consent(){
            match result{
                Err(e) if definitive(&e)=>return Err(e),
                Ok(true)=>{let _=notify(tx,window,Event::VpsResult(id,true,"Đã xác minh quyết định VPS."));},
                Ok(false)=>{let _=notify(tx,window,Event::VpsResult(id,true,"Yêu cầu đã hết hạn hoặc đã được xử lý."));},
                Err(_)=>{let _=notify(tx,window,Event::VpsResult(id,false,"Chưa xác minh được quyết định. Vui lòng thử lại."));},
            }
        }
        // Consent and shared observation remain independent of the local
        // PRIMARY result. No consent notice can grant WMS authority.
        if let Err(e)=runtime.business_sync_cycle(b,wake.clone(),mode!=Mode::Full){if definitive(&e){return Err(e);}}
        if let Some(permit)=runtime.remote_cycle(b,wake.clone()){self.remote_permit=Some(permit);return Ok(());}
        if let Some(result)=runtime.reap_remote_issue(b){
            let _=notify(tx,window,Event::PickerKickBusy(false));
            let msg=if result.is_ok(){"Máy chủ đã xác nhận lệnh Web hoặc gửi lệnh Agent; Agent đích chưa xác nhận thực thi."}else{"Chưa xác minh điều khiển từ xa; không coi là thành công."};
            let _=notify(tx,window,Event::CallCloseResult(msg.into()));
        }
        if let Err(e)=runtime.business_lock_cycle(b,wake.clone()){if definitive(&e){return Err(e);}}
        if let Some(result)=b.reap_unlock(){
            match result{Ok(true)=>{let _=notify(tx,window,Event::BusinessStatus("Đã xác nhận mở khóa Picker."));},
                Err(e) if definitive(&e)=>return Err(e),
                _=>{let _=notify(tx,window,Event::BusinessStatus("Chưa xác nhận mở khóa Picker."));}}
        }
        let rev=b.lock_revision();let busy=b.unlock_busy();
        if self.lock_revision!=Some(rev)||self.lock_busy!=busy||(!self.lock_display.is_empty()&&Instant::now()>=self.next_lock){
            self.lock_revision=Some(rev);self.lock_busy=busy;self.next_lock=Instant::now()+Duration::from_secs(8);
            self.lock_display=b.lock_view(usage_guard::now_ms());let _=notify(tx,window,Event::PickerLocks(self.lock_display.clone(),busy));
        }
        let consent=b.consent_notice();
        if self.consent!=consent{self.consent=consent.clone();let _=notify(tx,window,Event::VpsNotice(consent));}
        if !same_epoch(){b.network_transition()?;return Ok(());}
        // Serialized real browser ownership; takeover re-probes the same
        // managed session. The independent lease thread never uses UI flags.
        let ready_cell=Cell::new(ready);
        let sample=||local_proof(ready_cell.get()&&same_epoch(),owned&&same_epoch(),urgent);
        if let Some(ok)=runtime.confirm_incident_cycle(b,sample(),!route_blocked&&!mode.blocks_worker()&&same_epoch(),wake.clone()){log.record(LogCode::ConfirmIncident,u64::from(ok));}
        // Confirm, manual browser work, SKU and session validation are
        // serialized on this worker; none can execute inside this HA call.
        // Do not treat a read-only watchdog as a business mutation. Pending
        // ingress or a newly queued UI command conservatively defers handoff.
        let primary=b.healthy()&&b.role()==Role::Primary;
        let pending=b.pending_confirm();
        let protected_or_absent=web.as_ref().is_none_or(WebSession::protected);
        let role_sample=||{
            let mut l=sample();
            l.safe_handoff=!sku_active&&safe_serial_handoff(primary,protected_or_absent,pending,
                epoch.is_some()&&same_epoch(),signal.load(Ordering::Acquire),
                primary&&!pending&&native_handoff_idle(window,ui_busy));
            l
        };
        if Instant::now()>=self.next_ha{
            self.next_ha=Instant::now()+Duration::from_secs(1);
            let role_result=runtime.business_ha_cycle(b,role_sample,mode==Mode::Office,||{
                let verified=!route_blocked&&!degraded&&web.as_mut().is_some_and(WebSession::refresh_business_readiness);
                ready_cell.set(verified);verified&&same_epoch()
            },generation);
            if let Err(e)=role_result{
                self.next_ha=Instant::now()+Duration::from_secs(4);
                return Err(e);
            }
        }
        if !same_epoch(){b.network_transition()?;return Ok(());}
        let pending=b.pending_confirm();
        let target_sample=||{let mut l=sample();l.safe_handoff=!sku_active&&epoch.is_some()&&same_epoch()&&!pending&&!signal.load(Ordering::Acquire)&&native_handoff_idle(window,ui_busy);l};
        runtime.target_handoff_cycle(b,target_sample,||{let ok=!route_blocked&&!degraded&&web.as_mut().is_some_and(WebSession::targeted_preflight);ready_cell.set(ok);ok&&same_epoch()},generation)?;
        if let Some(message)=runtime.handoff_status(b){let _=notify(tx,window,Event::HandoffStatus(message));}
        if !same_epoch(){b.network_transition()?;return Ok(());}
        if let Some(task)=self.sku_task.as_ref(){
            if task.gate.route_active(){
                // A lane may change machine network only after this serialized
                // worker has observed its request and fenced every WMS action.
                if route_blocked&&task.gate.route_phase()==1&&same_epoch()&&task.gate.same_epoch()
                    &&!task.gate.cancel.load(Ordering::Acquire)&&!b.pending_confirm()
                    &&runtime.sku_worker_route_permit(b,sample(),&task.gate.generation).is_some(){
                    task.gate.route.store(4,Ordering::Release);
                }
                let p=if task.gate.route_phase()==2&&same_epoch()&&matches!(mode,Mode::Full|Mode::Restricted){
                    runtime.sku_worker_route_permit(b,sample(),&task.gate.generation)
                }else{None};
                let continuation=if task.gate.route_phase()==2&&same_epoch()&&matches!(mode,Mode::Full|Mode::Restricted)&&b.sku_confirmed_handover(&task.gate.generation){
                    runtime.sku_permit(b,sample(),true)
                }else{None};
                task.update_route(p,continuation,b.sku_route_authority_lost(&task.gate.generation));
            }else{
                let p=if !same_epoch()||mode.blocks_worker()&&mode!=Mode::Office{None}else{runtime.sku_permit(b,sample(),task.gate.read_only)};
                let continuation=if !task.gate.read_only&&same_epoch()&&!mode.blocks_worker()&&owned&&b.sku_confirmed_handover(&task.gate.generation){
                    runtime.sku_permit(b,sample(),true)
                }else{None};
                task.update(p,continuation);
            }
            if !task.gate.read_only&&b.pending_confirm(){task.cancel();}
        }
        // D157: no extra CDP command; only a fresh existing readiness sample when idle.
        if b.healthy()&&!route_blocked&&!degraded&&!sku_active&&ready_cell.get()&&same_epoch()&&
            !b.pending_confirm()&&!signal.load(Ordering::Acquire)&&native_handoff_idle(window,ui_busy){
            let primary=b.role()==Role::Primary;
            if let Some(ok)=web.as_mut().and_then(|w|w.passive_health(primary,true)){
                log.record(if primary{LogCode::D157PrimaryHealth}else{LogCode::D157SecondaryHealth},u64::from(ok));
            }
        }
        if runtime.business_confirm_due(b,sample()){
            let cancel=self.sku_task.as_ref().filter(|t|!t.gate.read_only).map(|t|t.gate.cancel.as_ref());
            let confirm_web=if route_blocked{None}else{web.as_mut()};
            let result=runtime.business_confirm_cycle(b,confirm_web,sample,wake.clone(),mode.wire(),generation,cancel)?;
            if result.stats.accepted>0||result.stats.acked>0{if let Some(w)=web.as_mut(){w.record_business_activity();}}
            if b.confirm_degraded(){
                ready_cell.set(false);self.next_ha=Instant::now();
                if let Some(ok)=runtime.confirm_incident_cycle(b,sample(),!route_blocked&&!mode.blocks_worker()&&same_epoch(),wake.clone()){log.record(LogCode::ConfirmIncident,u64::from(ok));}
                if !degraded{log.record(LogCode::ConfirmDegraded,1);wake();}
            }
            if route_blocked&&result.stats.pending>0{if let Some(task)=self.sku_task.as_ref(){task.cancel();}}
            for (code,count) in [(LogCode::ConfirmPending,result.stats.pending),(LogCode::ConfirmAcked,result.stats.acked),(LogCode::ConfirmDeferred,result.stats.deferred),(LogCode::ConfirmForeignTerminal,result.stats.foreign_terminal),(LogCode::ConfirmControlAck,result.stats.control_acked)]{if count>0{log.record(code,count as u64);}}
            if result.rest_error.is_some(){log.record(LogCode::ConfirmRestError,1);self.next_ha=Instant::now();}
        }
        runtime.business_activity_cycle(b,wake.clone());
        runtime.business_summary_cycle(b,sample(),wake.clone());
        let revision=b.history_revision();
        if self.history_revision!=Some(revision)&&notify(tx,window,Event::History(b.history_view(usage_guard::now_ms()))){self.history_revision=Some(revision);}
        if let Some((_,gateway))=config(){if let Some(result)=runtime.reap_picker_kick(b,gateway,wake.clone()){
            let _=notify(tx,window,Event::PickerKickBusy(false));
            let message=match result{Ok(true)=>{log.record(LogCode::PickerKick,1);"Đã thu hồi phiên PDA và đồng bộ Agent."},Ok(false)=>{log.record(LogCode::PickerKick,1);"Đã thu hồi phiên PDA; đồng bộ danh sách Agent chưa xác nhận."},Err(_)=>{log.record(LogCode::PickerKick,0);"Chưa xác minh thu hồi phiên PDA. Không coi là thành công."}};
            let _=notify(tx,window,Event::RosterNotice(message.into()));
        }}
        if let Some(result)=runtime.reap_call_close(b){
            let _=notify(tx,window,Event::PickerKickBusy(false));
            let message=match result{Ok(r)=>format!("Đã kết thúc {} yêu cầu gọi. Lỗi: {} · bỏ qua: {} · đồng bộ phụ chưa xác nhận: {}{}",r.resolved,r.failed,r.skipped,r.secondary_deferred,if r.interrupted{" · phiên hoặc mạng đã thay đổi"}else{""}),Err(_)=>"Chưa xác minh kết thúc yêu cầu gọi. Không coi là thành công.".into()};
            let _=notify(tx,window,Event::CallCloseResult(message));
        }
        if let Some(result)=runtime.reap_contact(b){
            let _=notify(tx,window,Event::PickerKickBusy(false));
            let message=match result{Ok(r)=>format!("Đã gửi: {} · đồng bộ phụ chưa xác nhận: {} · lỗi: {} · bỏ qua: {}{} · Chưa xác nhận từng Picker đã xem.",r.sent,r.secondary_deferred,r.failed,r.skipped,if r.interrupted{" · phiên hoặc mạng đã thay đổi"}else{""}),Err(_)=>"Chưa xác minh gửi liên hệ Picker.".into()};
            let _=notify(tx,window,Event::CallCloseResult(message));
        }
        if let Some(result)=runtime.reap_bulk(b,wake.clone()){
            use supra_agent_core::picker_admin::BulkOutcome;
            let _=notify(tx,window,Event::PickerKickBusy(false));
            match result{
                Ok(BulkOutcome::Preview(n))=>{let _=notify(tx,window,Event::BulkPreview(n));},
                Ok(BulkOutcome::Applied{affected,replay})=>{let _=notify(tx,window,Event::CallCloseResult(format!("Máy chủ đã thu hồi {affected} phiên Picker Android{}",if replay{" · yêu cầu đã xử lý trước đó"}else{""})));},
                Err(Error::Auth(auth::Error::Http(403)))=>{let _=notify(tx,window,Event::CallCloseResult("Máy chủ từ chối quyền Kích toàn bộ user (HTTP 403). Không coi là thành công.".into()));},
                Err(_)=>{let _=notify(tx,window,Event::CallCloseResult("Chưa xác minh Kích tất cả; không coi là thành công.".into()));}
            }
        }
        let calls=b.own_calls();if self.own_calls!=calls{self.own_calls=calls;let _=notify(tx,window,Event::OwnCalls(self.own_calls.clone()));}
        b.reap_roster(runtime.session());if !mode.blocks_worker(){runtime.reporter_cycle(b,wake.clone());}let busy=b.roster_busy();if self.roster_busy!=busy{self.roster_busy=busy;let _=notify(tx,window,Event::RosterBusy(busy));}
        let observed=b.observation_lines();
        if self.observation!=observed{
            self.observation=observed;let _=notify(tx,window,Event::Observation(self.observation.clone()));
        }
        let status=if !b.healthy(){"Relay: chưa xác minh được vai trò Agent"}
            else{match b.role(){
                Role::Primary if ready_cell.get()=>"Relay: PRIMARY · Web Confirm sẵn sàng",
                Role::Primary=>"Relay: PRIMARY · Web Confirm chưa sẵn sàng",
                Role::NextA=>"Relay: NGỦ ĐÔNG · NEXT A",
                Role::NextB=>"Relay: NGỦ ĐÔNG · NEXT B",
                Role::DeepHibernate=>"Relay: NGỦ ĐÔNG",
            }};
        let primary=b.healthy()&&b.role()==Role::Primary;
        let primary_changed=primary!=self.sku_primary;
        if primary_changed{
            self.sku_primary=primary;self.sku.reset_wake();
        }
        let shared=if !primary&&b.healthy(){b.sku_terminal_snapshot().and_then(|v|v.display(usage_guard::now_ms()))}else{None};
        if self.sku_task.is_none()&&(self.sku_shared_rows!=shared||primary_changed){
            let prior_shared=self.sku_shared_rows.is_some();self.sku_shared_rows=shared;
            if let Some(rows)=&self.sku_shared_rows{let _=notify(tx,window,Event::SkuRows(rows.clone()));}
            else if prior_shared||primary_changed{
                let _=notify(tx,window,Event::SkuRows(supra_agent_core::sku_coordinator::DisplayView::message("Chưa có trạng thái SKU đồng bộ hiện tại.")));
            }
        }
        let sku_ready=!route_blocked&&(!mode.blocks_worker()||mode==Mode::Office)&&same_epoch()&&b.sku_generation(sample()).is_some();
        let sku_web_ready=web.as_ref().is_some_and(WebSession::operational_ready);
        if sku_ready!=self.sku_ready||primary_changed||sku_web_ready!=self.sku_web_ready{
            self.sku_ready=sku_ready;self.sku_web_ready=sku_web_ready;
            let _=notify(tx,window,Event::SkuReady(sku_ready,primary,sku_web_ready));
        }
        let shift=b.schedule_view(sample());
        if self.shift!=shift{self.shift=shift;let _=notify(tx,window,Event::Schedule(self.shift.clone()));}
        if self.last_status!=Some(status){log.record(LogCode::HaTransition,1);}
        self.status(tx,window,if self.restore_target.is_some(){"Chưa khôi phục Wi-Fi ban đầu · tạm dừng WMS."}else{status});
        if let Some(task)=self.sku_task.as_mut(){task.serve_side(web);}
        self.reap_sku(web,tx,window);
        if self.sku_task.is_none()&&!self.route_blocked()&&sku_ready&&self.sku.due(usage_guard::now_ms())&&!signal.load(Ordering::Acquire){
            if let Err(e)=self.sku_start(runtime,web,tx,window,None,false,false,wake){
                if definitive(&e){return Err(e);}
                if self.sku.due(usage_guard::now_ms()){
                    self.sku.defer(usage_guard::now_ms(),supra_agent_core::sku_coordinator::NOT_READY_RECHECK_MS);
                }
            }
        }
        Ok(())
    }
    fn sku_render(&self,tx:&Sender<Event>,window:usize,message:&str){
        let mut lines=self.sku_lines.clone();
        if let Some(m)=&self.sku_metrics{lines.summary.push(m.clone());}
        if !message.is_empty(){lines.summary.push(message.into());}
        let _=notify(tx,window,Event::SkuRows(lines));
    }
    /// All entry points share the serialized owned browser and real session.
    /// Existing Confirm ingress can interrupt the side export; no automatic
    /// SKU request is issued without verified PRIMARY and a due local wake.
    fn reap_sku(&mut self,web:&mut Option<WebSession>,tx:&Sender<Event>,window:usize){
        if !self.sku_task.as_ref().is_some_and(SkuTask::finished){return;}
        let task=self.sku_task.take().unwrap();let read_only=task.gate.read_only;let restore=task.gate.restore.clone();
        if !read_only{if let Some(w)=web.as_mut(){let _=w.close_sku_side();}}
        if let Some(out)=task.finish(){self.sku=out.schedule;if let Some(l)=out.lines{self.sku_lines=l;}if out.metrics.is_some(){self.sku_metrics=out.metrics;}self.sku_render(tx,window,out.message);}
        else{self.sku.defer(usage_guard::now_ms(),supra_agent_core::sku_coordinator::ATTEMPT_COOLDOWN_MS);self.sku_render(tx,window,"Chưa xác minh được kết quả SKU.");}
        if let Ok(target)=restore.lock(){if target.is_some(){self.restore_target=target.clone();}}
        self.changed_browser();
        let _=notify(tx,window,Event::SkuBusy(false));
    }
    fn sku_start(&mut self,runtime:&mut SessionRuntime<'_>,web:&mut Option<WebSession>,tx:&Sender<Event>,window:usize,
        manual:Option<SecretText>,read_only:bool,test_route:bool,wake:Arc<dyn Fn()+Send+Sync>)->Result<(),Error>{
        use supra_agent_core::sku_coordinator as sku;
        if !RELEASE_PARITY_READY||self.sku_task.is_some()||self.route_blocked(){return Err(Error::BrowserUnavailable);}
        let mode=self.network.as_ref().ok_or(Error::BrowserUnavailable)?.mode();
        let office=mode==Mode::Office&&(!read_only||test_route);
        if mode.blocks_worker()&&!office{
            if read_only&&!test_route{
                if let Some(rows)=self.owner.as_ref().filter(|b|b.healthy()&&b.role()!=Role::Primary)
                    .and_then(|b|b.sku_terminal_snapshot()).and_then(|v|v.display(usage_guard::now_ms())){
                    self.sku_shared_rows=Some(rows.clone());let _=notify(tx,window,Event::SkuRows(rows));return Ok(());
                }
            }
            return Err(Error::BrowserUnavailable);
        }
        let profiles=if office{Some(windows_network::Profiles::load(runtime.usage_cache_dir()).map_err(|_|Error::BrowserUnavailable)?)}else{None};
        let read_only=read_only&&!office;
        let now=usage_guard::now_ms();
        if !test_route&&!read_only&&manual.is_none()&&(now+7*3600000).rem_euclid(86_400_000)<5*3600000{self.sku.defer(now,sku::Runtime::until_next_05(now));return Ok(());}
        let local=local_proof(web.as_ref().is_some_and(WebSession::operational_ready),web.as_ref().is_some_and(WebSession::protected),false);
        let b=self.owner.as_ref().ok_or(Error::NotAuthenticated)?;
        if !read_only&&b.pending_confirm(){return Err(Error::BrowserUnavailable);}
        let p=runtime.sku_permit(b,local,read_only).ok_or(Error::BrowserUnavailable)?;
        let epoch=self.network.as_ref().ok_or(Error::BrowserUnavailable)?.epoch();
        let terminal_cache=b.sku_terminal_snapshot();
        self.sku_task=Some(SkuTask::launch(std::mem::take(&mut self.sku),p,epoch,manual,read_only,profiles,test_route,runtime.usage_cache_dir().to_owned(),terminal_cache,tx.clone(),window,wake).map_err(|_|Error::BrowserUnavailable)?);
        let _=notify(tx,window,Event::SkuBusy(true));Ok(())
    }
}
fn definitive(e:&Error)->bool{
    matches!(e,Error::Shared(supra_agent_core::session_lifecycle::Error::SessionChanged)|Error::IdentityChanged)
}
// Separate single-flight read-only lane. Never performs HTTP on the serialized
// Confirm worker. Late results from replaced/refreshed sessions are discarded.
#[derive(Default)]
struct UsageLane{task:Option<thread::JoinHandle<()>>,last_boundary:Option<i64>,cycle:usage_view::CycleRefresh,restore_pending:bool}
impl UsageLane{
    fn restore(&mut self,runtime:&mut SessionRuntime<'static>,commands:&Sender<Action>,tx:&Sender<Event>,window:usize){
        if !self.restore_pending||self.task.is_some(){return;}
        self.restore_pending=false;
        if !runtime.session().is_some_and(|s|usage_view::allowed(&s.login_name,&s.app_user_id)){return;}
        let Ok(session)=runtime.network_session()else{return;};
        let cache_dir=runtime.usage_cache_dir().to_owned();let commands=commands.clone();
        if let Ok(task)=thread::Builder::new().name("supra-usage-cache".into()).spawn(move||{
            let snapshots=usage_view::cache::restore(&cache_dir,usage_guard::now_ms());
            let _=commands.send(Action::UsageCacheDone(session,snapshots));
        }){self.task=Some(task);let _=notify(tx,window,Event::UsageBusy(true));}
    }
    fn start(&mut self,range:UsageWindow,runtime:&mut SessionRuntime<'static>,mode:Mode,commands:&Sender<Action>,tx:&Sender<Event>,window:usize){
        if self.task.is_some(){return;}
        let now=usage_guard::now_ms();
        let message=if !RELEASE_PARITY_READY{"Usage chưa được kích hoạt trong bản CI nội bộ."}
            else if !usage_view::sync_allowed(now){"00:00–06:00: tạm dừng đồng bộ · giữ dữ liệu cũ."}
            else if mode.blocks_worker(){"Mạng hạn chế · chỉ xem dữ liệu đã tải."}
            else{""};
        if !message.is_empty(){let _=notify(tx,window,Event::UsageResult(range,None,message));return;}
        let Ok(session)=runtime.network_session()else{let _=notify(tx,window,Event::UsageResult(range,None,"Chưa xác minh được phiên Usage."));return;};
        if !usage_view::allowed(&session.login_name,&session.app_user_id){return;}
        let commands=commands.clone();let cache_dir=runtime.usage_cache_dir().to_owned();
        match thread::Builder::new().name("supra-usage-read".into()).spawn(move||{
            let result=supra_agent_core::windows_http::fetch_usage(range,&session,&cache_dir);
            let _=commands.send(Action::UsageDone(range,session,result));
        }){
            Ok(task)=>{self.task=Some(task);if range==UsageWindow::Day{self.last_boundary=Some(now.div_euclid(300_000));}else if range==UsageWindow::Cycle{self.cycle.started(now);}let _=notify(tx,window,Event::UsageBusy(true));},
            Err(_)=>{let _=notify(tx,window,Event::UsageResult(range,None,"Chưa khởi chạy được luồng Usage."));}
        }
    }
    fn export(&mut self,mode:supra_agent_core::usage_export::Mode,runtime:&mut SessionRuntime<'static>,network:Mode,commands:&Sender<Action>,tx:&Sender<Event>,window:usize){
        let fail=|msg|{let _=notify(tx,window,Event::UsageExportResult(None,msg));};
        if self.task.is_some()||!RELEASE_PARITY_READY||network.blocks_worker(){fail("Usage đang bận hoặc mạng hạn chế.");return;}
        let Some((_,gateway))=config().filter(|(_,g)|!g.is_empty())else{fail("Chưa có cấu hình Gateway Usage.");return;};
        if runtime.require_current().is_err(){fail("Chưa xác minh được phiên xuất Usage.");return;}
        let Ok(actor)=runtime.network_session()else{fail("Chưa xác minh được phiên xuất Usage.");return;};
        if !usage_view::allowed(&actor.login_name,&actor.app_user_id){fail("Phiên không có quyền xuất Usage.");return;}
        let commands=commands.clone();
        match thread::Builder::new().name("supra-usage-evidence".into()).spawn(move||{
            let result=supra_agent_core::windows_http::fetch_usage_export(gateway,&actor,mode);
            let _=commands.send(Action::UsageExportDone(actor,result));
        }){
            Ok(task)=>{self.task=Some(task);let _=notify(tx,window,Event::UsageBusy(true));},
            Err(_)=>fail("Chưa khởi chạy được luồng xuất Usage."),
        }
    }
    fn auto(&mut self,runtime:&mut SessionRuntime<'static>,mode:Mode,commands:&Sender<Action>,tx:&Sender<Event>,window:usize){
        if self.restore_pending{self.restore(runtime,commands,tx,window);return;}
        let now=usage_guard::now_ms();let slot=now.div_euclid(300_000);
        if self.task.is_some()||self.last_boundary==Some(slot)||!usage_view::sync_allowed(now)||mode.blocks_worker()||
            !runtime.session().is_some_and(|s|usage_view::allowed(&s.login_name,&s.app_user_id)){return;}
        // At most one attempt per five-minute slot, including transport failure.
        self.last_boundary=Some(slot);
        self.start(UsageWindow::Day,runtime,mode,commands,tx,window);
    }
    fn complete(&mut self){
        if let Some(task)=self.task.take(){let _=task.join();}
    }
}
impl Drop for UsageLane{fn drop(&mut self){self.complete();}}
#[derive(Default)]
struct UpdateLane{task:Option<thread::JoinHandle<()>>,cancel:Arc<AtomicBool>,ready:Option<supra_agent_core::windows_update::Prepared>,auto_apply:bool}
impl UpdateLane{
    fn check(&mut self,mode:Mode,commands:&Sender<Action>,tx:&Sender<Event>,window:usize,repair:bool,auto_apply:bool){
        if self.task.is_some(){return;}
        if let Some(p)=self.ready.as_ref(){
            if (p.version()==supra_agent_core::update_channel::Version::CURRENT)==repair{
                let _=notify(tx,window,Event::UpdateReady(p.version().number(),repair,p.release_notes(),auto_apply));return;
            }
        }
        // Explicitly choosing the other operation discards only its private
        // uninstalled staged package, not an active or legacy installation.
        self.ready.take();
        let Some(signer)=supra_agent_core::release_signing::configured_release_key()else{
            let _=notify(tx,window,Event::UpdateStatus("Chưa có cấu hình người ký Rust được xác minh."));return;
        };
        if !RELEASE_PARITY_READY||mode.blocks_worker(){
            let _=notify(tx,window,Event::UpdateStatus("Chưa đủ điều kiện kiểm tra kênh Rust."));return;
        }
        let Some(base)=std::env::var_os("LOCALAPPDATA").map(PathBuf::from)else{
            let _=notify(tx,window,Event::UpdateStatus("Không xác định được thư mục cập nhật Rust."));return;
        };
        self.cancel.store(false,Ordering::Release);self.auto_apply=auto_apply;
        let cancel=self.cancel.clone();let commands=commands.clone();let events=tx.clone();
        let _=notify(tx,window,Event::UpdateProgress(0,repair));
        match thread::Builder::new().name("supra-rust-ota".into()).spawn(move||{
            let result=supra_agent_core::windows_update::prepare_with_progress(base,signer,&cancel,repair,|p|{
                let _=notify(&events,window,Event::UpdateProgress(p,repair));
            });
            let _=commands.send(Action::UpdateDone(result));
        }){
            Ok(task)=>self.task=Some(task),
            Err(_)=>{let _=notify(tx,window,Event::UpdateStatus("Không khởi chạy được luồng cập nhật."));}
        }
    }
    fn complete(&mut self){if let Some(task)=self.task.take(){let _=task.join();}}
    fn cancel_download(&mut self){self.cancel.store(true,Ordering::Release);self.ready.take();}
}
impl Drop for UpdateLane{fn drop(&mut self){self.cancel.store(true,Ordering::Release);self.complete();}}
fn submit_support_async(actor:Arc<auth::AuthenticatedSession>,id:String,retried:bool,commands:Sender<Action>)->bool{
    thread::Builder::new().name("supra-support-request".into()).spawn(move||{
        let result=supra_agent_core::windows_http::submit_support_request(&actor,&id);
        let _=commands.send(Action::SupportDone{actor,id,retried,result});
    }).is_ok()
}
fn same_support_actor(a:&auth::AuthenticatedSession,b:&auth::AuthenticatedSession)->bool{
    a.firebase_uid==b.firebase_uid&&a.app_user_id==b.app_user_id&&a.login_name==b.login_name&&a.role==b.role&&a.base_role==b.base_role
}
/// v195 D149 transaction. The serialized native worker owns the Host;
/// never copy a live profile or retain PRIMARY authority during disk work.
fn move_browser_storage(runtime:&mut SessionRuntime<'static>,business:&mut ApplicationBusiness,web:&mut Option<WebSession>,selected:&std::path::Path,tx:&Sender<Event>,window:usize)->Result<bool,Error>{
    use supra_agent_core::windows_browser_storage as storage;
    if !RELEASE_PARITY_READY||business.route_blocked()||business.sku_task.is_some()||
        business.owner.as_ref().is_some_and(NativeBusiness::pending_confirm){return Err(Error::BrowserUnavailable);}
    runtime.require_current()?;
    let paths=runtime.usage_cache_dir().parent().and_then(|p|p.parent()).and_then(LocalPaths::from_local_app_data).ok_or(Error::LocalStorage)?;
    let source=storage::current_root(&paths).map_err(|_|Error::LocalStorage)?;
    let target=storage::target_root(&paths,selected).map_err(|_|Error::LocalStorage)?;
    if source==target{return Ok(false);}
    let was_active=web.is_some();let suppressed=business.suppressed;
    business.suppressed=true;business.storage_hold=true;
    // Clear the lease/listeners before any potentially long disk operation.
    if let Err(e)=business.stop(runtime){return Err(e);}
    if let Err(e)=stop_web(web){return Err(e);}
    business.changed_browser();
    let reopen=|runtime:&mut SessionRuntime<'static>,web:&mut Option<WebSession>|->Result<(),Error>{
        runtime.require_current()?;
        if was_active{
            let mut w=WebSession::open(runtime)?;
            // Keep ownership if verification fails; rollback may proceed
            // only after the owned Host has actually stopped.
            let proof=w.verify_storage_reopen();
            *web=Some(w);
            proof?;
            let shown=web.as_ref().ok_or(Error::BrowserUnavailable)?.window();
            if !notify(tx,window,Event::WebOpened(shown,false)){return Err(Error::BrowserUnavailable);}
        }
        Ok(())
    };
    let migration=match storage::migrate_closed(&paths,&target){
        Ok(Some(m))=>m,
        Ok(None)=>{
            reopen(runtime,web)?;business.suppressed=suppressed;business.storage_hold=false;business.changed_browser();return Ok(false);
        },
        Err(_)=>{
            if storage::current_root(&paths).is_ok_and(|p|p==source){
                reopen(runtime,web)?;business.suppressed=suppressed;business.storage_hold=false;business.changed_browser();
            }
            return Err(Error::LocalStorage);
        }
    };
    if let Err(e)=reopen(runtime,web){
        stop_web(web)?;
        migration.rollback(&paths).map_err(|_|Error::LocalStorage)?;
        // A replaced session cannot reopen a browser. Keep the old root.
        if definitive(&e){return Err(e);}
        reopen(runtime,web)?;
        business.suppressed=suppressed;business.storage_hold=false;business.changed_browser();
        return Err(e);
    }
    let cleanup=match migration.finalize(&paths){
        Ok(cleanup)=>cleanup,
        Err(_)=>{stop_web(web)?;return Err(Error::LocalStorage);}
    };
    business.suppressed=suppressed;business.storage_hold=false;business.changed_browser();
    Ok(cleanup)
}
fn reset_browser_profile(runtime:&mut SessionRuntime<'static>,business:&mut ApplicationBusiness,web:&mut Option<WebSession>,proof:&SecretText,tx:&Sender<Event>,window:usize)->Result<(),Error>{
    if !RELEASE_PARITY_READY||business.route_blocked()||business.sku_task.is_some()||
        business.owner.as_ref().is_some_and(NativeBusiness::pending_confirm){return Err(Error::BrowserUnavailable);}
    runtime.require_current()?;
    runtime.verify_action(&proof.0)?;
    runtime.require_current()?;
    if business.owner.as_ref().is_some_and(NativeBusiness::pending_confirm){return Err(Error::BrowserUnavailable);}
    let paths=runtime.usage_cache_dir().parent().and_then(|p|p.parent()).and_then(LocalPaths::from_local_app_data).ok_or(Error::LocalStorage)?;
    business.suppressed=true;business.storage_hold=true;
    business.stop(runtime)?;
    stop_web(web)?;
    business.changed_browser();
    supra_agent_core::windows_browser_storage::reset_closed_profile(&paths).map_err(|_|Error::LocalStorage)?;
    runtime.require_current()?;
    let mut fresh=WebSession::open(runtime)?;
    let verified=fresh.verify_storage_reopen();
    *web=Some(fresh);
    if let Err(e)=verified{stop_web(web)?;return Err(e);}
    let shown=web.as_ref().ok_or(Error::BrowserUnavailable)?.window();
    if !notify(tx,window,Event::WebOpened(shown,true)){stop_web(web)?;return Err(Error::BrowserUnavailable);}
    business.suppressed=false;business.storage_hold=false;business.changed_browser();
    Ok(())
}
fn worker(mut runtime:SessionRuntime<'static>,rx:Receiver<Action>,commands:Sender<Action>,tx:Sender<Event>,window:usize,ui_busy:Arc<AtomicBool>,helper_issue:bool)->io::Result<()>{
    let mut web:Option<WebSession>=None;
    let mut rows:Vec<(String,&'static str)>=Vec::new();
    let mut business=ApplicationBusiness::new();
    // A malformed/unreadable marker also holds WMS. Never assume a
    // successful restore after a crash or silently delete the record.
    business.restore_target=match windows_network::pending_restore(runtime.usage_cache_dir()){
        Ok(v)=>v,Err(_)=>Some(String::new())
    };
    let mut usage=UsageLane::default();let usage_commands=commands.clone();
    let mut update=UpdateLane::default();let mut startup_repair_checked=false;let mut startup_update_checked=false;
    let mut monitor=supra_agent_core::windows_web_monitor::Monitor::default();
    let mut monitor_pid=None;
    let mut visual_ready:Option<HostWindow>=None;
    let mut storage_scan:Option<thread::JoinHandle<()>>=None;
    let storage_cancel=Arc::new(AtomicBool::new(false));
    let mut watchdog=supra_agent_core::windows_watchdog::Guard::default();let mut watchdog_next=Instant::now();
    let started=usage_guard::now_ms();let log=Log::start(runtime.logs_dir());if helper_issue{log.record(LogCode::ActionFailed,1);}let mut log_warned=false;
    let mut delivery=runtime.log_delivery();delivery.recover_local(&log,started);let mut support_inflight:Option<String>=None;let mut manual_log_pending=false;
    let signal=Arc::new(AtomicBool::new(false));let flag=signal.clone();
    let wake:Arc<dyn Fn()+Send+Sync>=Arc::new(move||{
        if !flag.swap(true,Ordering::AcqRel)&&commands.send(Action::BusinessWake).is_err(){flag.store(false,Ordering::Release);}
    });
    let mut crash_exit=false;
    let worker_result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||{
    loop{
        let action=if RELEASE_PARITY_READY&&runtime.session().is_some(){
            match rx.recv_timeout(Duration::from_secs(1)){
                Ok(a)=>a,Err(RecvTimeoutError::Timeout)=>Action::BusinessWake,
                Err(RecvTimeoutError::Disconnected)=>break,
            }
        }else if RELEASE_PARITY_READY&&runtime.session().is_none()&&config().is_some(){
            match rx.recv_timeout(delivery.idle_wait(usage_guard::now_ms())){
                Ok(a)=>a,Err(RecvTimeoutError::Timeout)=>{
                    if let Some((_,gateway))=config(){if delivery.tick(&log,None,gateway,wake.clone()).is_some(){manual_log_pending=false;}}
                    continue;
                },
                Err(RecvTimeoutError::Disconnected)=>break,
            }
        }else{match rx.recv(){Ok(a)=>a,Err(_)=>break}};
        supra_agent_core::connection_diagnostics::flush(&log);
        if matches!(&action,Action::Shutdown|Action::CrashShutdown){crash_exit=matches!(&action,Action::CrashShutdown);break;}
        let was_authenticated=runtime.session().is_some();
        let action=match action{
            Action::VisualDiagnostic(host,report)=>{
                if RELEASE_PARITY_READY&&runtime.session().is_some()&&web.as_ref().is_some_and(|w|w.window().same_instance(&host)){
                    // Typed values only, no extra CDP, provider call or HA authority.
                    match report{
                        VisualProbe::Sample(p)=>{
                            log.record(LogCode::WebVisualClass,p.class());
                            log.record(LogCode::WebVisualWhite,u64::from(p.white));
                            log.record(LogCode::WebVisualDark,u64::from(p.dark));
                            log.record(LogCode::WebVisualDominant,u64::from(p.dominant));
                            log.record(LogCode::WebVisualDomReady,u64::from(web.as_ref().is_some_and(WebSession::operational_ready)));
                        },
                        VisualProbe::NotForeground=>log.record(LogCode::WebVisualSkipped,1),
                        VisualProbe::SmallViewport=>log.record(LogCode::WebVisualSkipped,2),
                        VisualProbe::OccludedOrUnavailable=>log.record(LogCode::WebVisualSkipped,3),
                    }
                }
                continue;
            },
            Action::LogSend=>{
                use supra_agent_core::windows_log_delivery::ManualSend;
                let disposition=if !manual_log_pending&&RELEASE_PARITY_READY{
                    config().map_or(ManualSend::Unavailable,|(_,gateway)|delivery.manual(&log,runtime.log_session(),gateway,wake.clone()))
                }else{ManualSend::Unavailable};
                if disposition==ManualSend::Sending{manual_log_pending=true;}
                let status=match disposition{ManualSend::Sending=>"Đang đóng gói và gửi Logs…",
                    ManualSend::LocalQueued=>"Đã yêu cầu đóng gói Logs tại máy; chưa gửi.",
                    ManualSend::Unavailable=>"Chưa đủ điều kiện gửi Logs hoặc đang gửi."};
                let _=notify(&tx,window,Event::LogStatus(status,manual_log_pending));
                continue;
            },
            Action::SupportSend=>{
                if support_inflight.is_some(){continue;}
                let queued=if RELEASE_PARITY_READY{
                    match (runtime.support_actor(false),windows_session::fresh_guid()){
                        (Ok(actor),Ok(guid))=>{
                            let id=format!("support-{guid}");
                            if submit_support_async(actor,id.clone(),false,usage_commands.clone()){support_inflight=Some(id);true}else{false}
                        },
                        _=>false
                    }
                }else{false};
                if !queued{
                    let _=notify(&tx,window,Event::SupportResult(None,"Chưa đủ quyền hoặc chưa xác minh được phiên Agent."));
                    wake();
                }
                continue;
            },
            Action::SupportDone{actor,id,retried,result}=>{
                if support_inflight.as_deref()!=Some(id.as_str()){continue;}
                let current=runtime.session().is_some_and(|s|same_support_actor(s,&actor));
                if current&&!retried&&matches!(&result,Err(401)){
                    if let Ok(next)=runtime.support_actor(true){
                        if same_support_actor(&next,&actor)&&submit_support_async(next,id.clone(),true,usage_commands.clone()){continue;}
                    }
                }
                support_inflight=None;
                let accepted=if current{result.ok()}else{None};
                log.record(LogCode::SupportRequest,if accepted.is_some(){1}else{0});
                let message=if accepted.is_some(){"Máy chủ đã tiếp nhận yêu cầu log."}else{"Chưa xác minh được máy chủ tiếp nhận yêu cầu log."};
                let _=notify(&tx,window,Event::SupportResult(accepted,message));wake();continue;
            },
            Action::StorageMeasure=>{
                if storage_scan.as_ref().is_some_and(|t|!t.is_finished()){continue;}
                if let Some(t)=storage_scan.take(){let _=t.join();}
                let base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
                let ready=base.as_ref().is_some_and(|b|supra_agent_core::distribution::web_bundle_available(b));
                if update.task.is_some(){
                    let _=notify(&tx,window,Event::StorageMeasured(None,ready));continue;
                }
                let _=notify(&tx,window,Event::StorageMeasureBusy);
                storage_cancel.store(false,Ordering::Release);
                let cancel=storage_cancel.clone();let events=tx.clone();
                match thread::Builder::new().name("supra-rust-storage-measure".into()).spawn(move||{
                    let result=base.and_then(|b|LocalPaths::from_local_app_data(&b)).and_then(|p|supra_agent_core::windows_browser_storage::measure(&p,&cancel).ok());
                    let _=notify(&events,window,Event::StorageMeasured(result,ready));
                }){
                    Ok(t)=>storage_scan=Some(t),
                    Err(_)=>{let _=notify(&tx,window,Event::StorageMeasured(None,ready));}
                }
                continue;
            },
            Action::WebRepair=>{
                let available=std::env::var_os("LOCALAPPDATA").map(PathBuf::from).is_some_and(|b|supra_agent_core::distribution::web_bundle_available(&b));
                if !RELEASE_PARITY_READY||runtime.session().is_none()||web.is_some()||business.storage_hold||available{
                    let _=notify(&tx,window,Event::UpdateStatus(if available{"Web Agent đang khả dụng; không tải lại."}else{"Chưa đủ điều kiện khôi phục Web Agent."}));
                }else{
                    update.check(business.network.as_ref().map_or(Mode::Unknown,|n|n.mode()),&usage_commands,&tx,window,true,true);
                }
                continue;
            },
            Action::UpdateCheck=>{
                update.check(business.network.as_ref().map_or(Mode::Unknown,|n|n.mode()),&usage_commands,&tx,window,false,true);
                continue;
            },
            Action::UpdateCancel=>{
                update.cancel_download();
                if update.task.is_none(){let _=notify(&tx,window,Event::UpdateStatus("Đã hủy gói Rust chưa cài."));}
                continue;
            },
            Action::UpdateDone(result)=>{
                update.complete();
                if update.cancel.load(Ordering::Acquire){drop(result);let _=notify(&tx,window,Event::UpdateStatus("Đã hủy tải gói Rust; bản đang chạy được giữ nguyên."));continue;}
                match result{
                    Ok(Some(p))=>{let repair=p.version()==supra_agent_core::update_channel::Version::CURRENT;let version=p.version().number();let notes=p.release_notes();update.ready=Some(p);let _=notify(&tx,window,Event::UpdateReady(version,repair,notes,update.auto_apply));},
                    Ok(None)=>{let _=notify(&tx,window,Event::UpdateStatus("Agent Rust đang ở phiên bản mới nhất hoặc Web Agent đã khả dụng."));},
                    Err(_)=>{let _=notify(&tx,window,Event::UpdateStatus("Không tải/xác minh được gói Rust. Bản đang chạy được giữ nguyên."));},
                }
                continue;
            },
            Action::UpdateApply=>{
                let signer=supra_agent_core::release_signing::configured_release_key();
                let mut close=false;
                let status=if !RELEASE_PARITY_READY||signer.is_none()||update.ready.is_none(){"Chưa có gói cập nhật Rust được xác minh."}
                else if update.cancel.load(Ordering::Acquire){"Gói Rust đã bị hủy."}
                else if update.ready.as_ref().is_some_and(|p|p.version()==supra_agent_core::update_channel::Version::CURRENT)&&runtime.session().is_none(){"Đăng nhập Agent trước khi cài gói khôi phục Web Agent."}
                else if business.storage_hold||storage_scan.as_ref().is_some_and(|t|!t.is_finished()){"Chờ kiểm tra dung lượng hoàn tất hoặc khôi phục nơi lưu Web Agent trước khi cài."}
                else if business.stop(&mut runtime).and_then(|_|stop_web(&mut web)).is_err(){"Chưa xác minh dừng nghiệp vụ/Web Agent. Không cài cập nhật."}
                else if update.ready.as_mut().unwrap().launch().is_err(){"Chưa khởi chạy được bộ cài. Gói đã tải vẫn được giữ."}
                else{close=true;"Đã bàn giao bộ cài Rust đã xác minh; Agent sẽ khởi động lại sau khi cài."};
                let _=notify(&tx,window,Event::UpdateApplied{close,web_open:web.is_some(),status});
                if close{break;}
                if RELEASE_PARITY_READY&&runtime.session().is_some(){wake();}
                continue;
            },
            Action::UsageExport(mode)=>{
                usage.export(mode,&mut runtime,business.network.as_ref().map_or(Mode::Unknown,|n|n.mode()),&usage_commands,&tx,window);
                continue;
            },
            Action::UsageExportDone(actor,result)=>{
                usage.complete();let _=notify(&tx,window,Event::UsageBusy(false));
                // Reverify the exact actor after the long gateway read, before
                // committing the local file. Never disclose stale-session data.
                let current=runtime.session().is_some_and(|s|std::ptr::eq(s,actor.as_ref()))&&runtime.require_current().is_ok()&&
                    runtime.session().is_some_and(|s|std::ptr::eq(s,actor.as_ref())&&usage_view::allowed(&s.login_name,&s.app_user_id));
                let path=if current{result.and_then(|bytes|supra_agent_core::usage_export::save_desktop(&bytes,usage_guard::now_ms()).ok()).and_then(|p|p.file_name().map(|n|n.to_string_lossy().into_owned()))}else{None};
                log.record(LogCode::UsageExport,u64::from(path.is_some()));
                let msg=if path.is_some(){"Đã xuất ZIP Usage ra Desktop."}else{"Chưa xuất được ZIP Usage; kiểm tra phiên, Gateway hoặc quyền thư mục."};
                let _=notify(&tx,window,Event::UsageExportResult(path,msg));continue;
            },
            Action::UsageFetch(range)=>{
                usage.start(range,&mut runtime,business.network.as_ref().map_or(Mode::Unknown,|n|n.mode()),&usage_commands,&tx,window);
                continue;
            },
            Action::UsageDone(range,actor,result)=>{
                usage.complete();
                let _=notify(&tx,window,Event::UsageBusy(false));
                // A token refresh may also change Arc identity. Discard rather
                // than presenting stale-session data; the next slot can retry.
                if runtime.session().is_some_and(|s|std::ptr::eq(s,actor.as_ref())){
                    let success=result.is_some();let now=usage_guard::now_ms();
                    if success&&range==UsageWindow::Cycle{usage.cycle.succeeded(now);}
                    let msg=if success{"Đã tải số liệu nguồn."}else{"Dữ liệu nguồn chậm hoặc lỗi · giữ số liệu lần trước."};
                    let _=notify(&tx,window,Event::UsageResult(range,result,msg));
                    if success&&range==UsageWindow::Day&&!usage.restore_pending&&usage.cycle.due(now){
                        usage.start(UsageWindow::Cycle,&mut runtime,business.network.as_ref().map_or(Mode::Unknown,|n|n.mode()),&usage_commands,&tx,window);
                    }
                }
                if usage.restore_pending{usage.restore(&mut runtime,&usage_commands,&tx,window);}
                continue;
            },
            Action::UsageCacheDone(actor,snapshots)=>{
                usage.complete();let _=notify(&tx,window,Event::UsageBusy(false));
                if runtime.session().is_some_and(|s|std::ptr::eq(s,actor.as_ref())){
                    let now=usage_guard::now_ms();
                    for (range,snapshot) in &snapshots{
                        if *range==UsageWindow::Cycle{usage.cycle.succeeded(snapshot.received_ms);}
                        if *range==UsageWindow::Day&&snapshot.fresh(now)&&snapshot.received_ms.div_euclid(300_000)==now.div_euclid(300_000){
                            usage.last_boundary=Some(now.div_euclid(300_000));
                        }
                    }
                    let _=notify(&tx,window,Event::UsageRestored(snapshots));
                }else if runtime.session().is_some_and(|s|usage_view::allowed(&s.login_name,&s.app_user_id)){
                    usage.restore_pending=true;
                }
                if usage.restore_pending{usage.restore(&mut runtime,&usage_commands,&tx,window);}
                continue;
            },
            action=>action,
        };
        if matches!(&action,Action::BusinessWake){
            signal.store(false,Ordering::Release);
            match business.tick(&mut runtime,&mut web,&tx,window,wake.clone(),&signal,&ui_busy,&log){
                Err(e) if definitive(&e)=>{
                    delivery.cancel();log.record(LogCode::SessionRevoked,1);delivery.seal_local(&log,"session");business.revoke_local();
                    if let Some(w)=web.as_mut(){let _=w.protect();}
                    let stopped=stop_web(&mut web).is_ok();let cleared=runtime.expire_local().is_ok();
                    rows.clear();
                    let _=notify(&tx,window,Event::BusinessRevoked{web_open:web.is_some(),cleaned:stopped&&cleared});
                },
                Err(_)=>business.status(&tx,window,"Relay: chưa xác minh được nghiệp vụ; không thực hiện Confirm thiếu quyền."),
                Ok(())=>{},
            }
            if runtime.session().is_none(){
                if was_authenticated{if watchdog.disarm().is_err(){log.record(LogCode::ActionFailed,1);}watchdog_next=Instant::now();}
                if monitor.sync(None,runtime.instance_id(),runtime.usage_cache_dir()){
                    let _=notify(&tx,window,Event::WebMonitor(None));
                }
            }else if RELEASE_PARITY_READY&&!business.route_blocked(){
                let pid=web.as_ref().map(WebSession::monitor_pid);
                if monitor_pid!=pid{monitor_pid=pid;monitor.host_changed();}
                monitor.observe(web.as_ref().and_then(WebSession::monitor_health),
                    business.owner.as_ref().map(NativeBusiness::role),
                    ||web.as_ref().and_then(WebSession::monitor_resource),Instant::now(),&log);
            }
            let ready=web.as_ref().filter(|w|runtime.session().is_some()&&w.operational_ready()).map(WebSession::window);
            if let Some(host)=ready.as_ref(){if !visual_ready.as_ref().is_some_and(|old|old.same_instance(host)){let _=notify(&tx,window,Event::WebDomReady(host.clone()));}}
            visual_ready=ready;
            if let Some(permit)=business.remote_permit.take(){
                let result=runtime.execute_remote(permit,|r|business.stop(r).and_then(|_|stop_web(&mut web)));
                let close=matches!(result,Ok(true));let authenticated=runtime.session().is_some();
                if close||!authenticated{if watchdog.disarm().is_err(){log.record(LogCode::ActionFailed,1);}watchdog_next=Instant::now();delivery.cancel();delivery.seal_local(&log,"session");
                    monitor.sync(None,runtime.instance_id(),runtime.usage_cache_dir());let _=notify(&tx,window,Event::WebMonitor(None));
                }
                let status=match result{Ok(true)=>"Agent nhận lệnh tắt đã được máy chủ xác thực.",Ok(false)=>"Đã đăng xuất theo lệnh máy chủ.",Err(_)=>"Lệnh từ xa được xác thực nhưng chưa xác minh dừng/đăng xuất an toàn."};
                if !notify(&tx,window,Event::Finished{authenticated,user:runtime.session().map(|s|s.login_name.clone()),status,close,web_open:web.is_some(),web_locked:web.as_ref().is_none_or(WebSession::protected)}){break;}
                if close{break;}
                continue;
            }
            if log.failed()&&!log_warned{log_warned=true;let _=notify(&tx,window,Event::BusinessStatus("Nhật ký Rust gặp lỗi ghi cục bộ; cần kiểm tra dung lượng/quyền thư mục."));}
            if RELEASE_PARITY_READY{
                if runtime.session().is_some()&&Instant::now()>=watchdog_next{
                    watchdog_next=Instant::now()+Duration::from_secs(60);
                    if watchdog.ensure().is_err(){log.record(LogCode::ActionFailed,1);}
                }
                let mode=business.network.as_ref().map_or(Mode::Unknown,|n|n.mode());
                // Once per process on a full network; reuse existing wake loop.
                if !startup_update_checked&&runtime.session().is_some()&&mode==Mode::Full
                    &&!business.storage_hold&&!ui_busy.load(Ordering::Acquire)&&update.task.is_none()&&update.ready.is_none()
                    &&std::env::var_os("LOCALAPPDATA").map(PathBuf::from).is_some_and(|b|supra_agent_core::distribution::web_bundle_available(&b)){
                    startup_update_checked=true;update.check(mode,&usage_commands,&tx,window,false,true);
                }
                usage.auto(&mut runtime,mode,&usage_commands,&tx,window);
                if let Some((_,gateway))=config(){
                    if let Some(s)=runtime.log_session(){
                        if let Some(b)=business.owner.as_mut(){
                            let now=usage_guard::now_ms();
                            while let Some(r)=b.take_log_receipt(){delivery.observe_receipt(r);}
                            if let Some(r)=b.pending_support(now).cloned(){
                                let id=r.id.clone();if delivery.support(&log,&s,r,now){b.mark_support_queued(&id);}
                            }
                        }
                    }
                    if let Some(ok)=delivery.tick(&log,runtime.log_session(),gateway,wake.clone()){
                        if manual_log_pending{manual_log_pending=false;let _=notify(&tx,window,Event::LogStatus(
                            if ok{"Lượt gửi Logs đã hoàn tất."}else{"Logs chưa có biên nhận hoàn tất; giữ lại để gửi theo lịch."},false));}
                    }
                }
            }
            continue;
        }
        if let Action::VpsDecision(id,decision)=&action{
            let result=if RELEASE_PARITY_READY{
                business.owner.as_mut().ok_or(Error::NotAuthenticated)
                    .and_then(|b|runtime.start_consent_decision(b,id,*decision,wake.clone()))
            }else{Ok(false)};
            match result{
                Ok(true)=>{},
                Ok(false)=>{let _=notify(&tx,window,Event::VpsResult(id.clone(),true,"Yêu cầu không còn hợp lệ."));},
                Err(e) if definitive(&e)=>{
                    delivery.cancel();log.record(LogCode::SessionRevoked,1);delivery.seal_local(&log,"session");business.revoke_local();
                    if let Some(w)=web.as_mut(){let _=w.protect();}
                    let stopped=stop_web(&mut web).is_ok();let cleared=runtime.expire_local().is_ok();
                    if watchdog.disarm().is_err(){log.record(LogCode::ActionFailed,1);}watchdog_next=Instant::now();
                    rows.clear();let _=notify(&tx,window,Event::BusinessRevoked{web_open:web.is_some(),cleaned:stopped&&cleared});
                },
                Err(_)=>{let _=notify(&tx,window,Event::VpsResult(id.clone(),false,"Chưa xác minh được quyết định. Vui lòng thử lại."));},
            }
            continue;
        }
        let roster_action=matches!(&action,Action::PickerKick(..)|Action::PickerContact(..)|Action::RemoteIssue(..)|Action::BulkPreview|Action::BulkApply(..)|Action::CallResolve(..)|Action::CallClose);
        let log_code=match &action{
            Action::Restore=>LogCode::Restore,Action::Code(..)=>LogCode::CodeRequest,Action::Login(..)=>LogCode::Login,Action::Logout(..)=>LogCode::Logout,Action::Exit(..)=>LogCode::Exit,
            Action::OpenWeb=>LogCode::WebOpen,Action::CheckWeb=>LogCode::WebCheck,Action::ProtectWeb=>LogCode::WebProtect,Action::UnlockWeb(..)=>LogCode::WebUnlock,Action::StopWeb(..)|Action::ResetWeb(..)|Action::StorageMove(..)=>LogCode::WebStop,
            Action::ManualSearch(..)=>LogCode::ManualSearch,Action::ManualConfirm(..)=>LogCode::ManualConfirm,Action::SkuRefresh=>LogCode::SkuRefresh,Action::SkuManual(..)=>LogCode::SkuManual,Action::NetworkRefresh|Action::NetworkProfiles|Action::NetworkSave(..)|Action::NetworkTest=>LogCode::NetworkRefresh,Action::Schedule(..)=>LogCode::Schedule,Action::PickerKick(..)=>LogCode::PickerKick,Action::RosterRefresh=>LogCode::RosterRefresh,Action::HandoffRefresh=>LogCode::HandoffRefresh,Action::HandoffSend(..)=>LogCode::HandoffSend,Action::PickerUnlock(..)=>LogCode::PickerUnlock,_=>LogCode::ActionFailed};
        let invalidate=matches!(&action,Action::Restore|Action::Login(..)|Action::Logout(..)|Action::Exit(..)|Action::OpenWeb|Action::ProtectWeb|Action::UnlockWeb(..)|Action::StopWeb(..)|Action::ResetWeb(..)|Action::StorageMove(..));
        if invalidate{rows.clear();}
        let schedule_boundary=matches!(&action,Action::Schedule(..));
        let storage_change=matches!(&action,Action::StorageMove(..));
        let profile_reset=matches!(&action,Action::ResetWeb(..));
        let authenticating=matches!(&action,Action::Restore|Action::Login(..));
        let browser_change=matches!(&action,Action::OpenWeb|Action::ProtectWeb|Action::UnlockWeb(..)|Action::StopWeb(..));
        if browser_change{
            business.stop_sku();if let Some(w)=web.as_mut(){let _=w.close_sku_side();}
            let _=notify(&tx,window,Event::SkuBusy(false));
        }else if matches!(&action,Action::ManualSearch(..)|Action::ManualConfirm(..)){
            if let Some(task)=business.sku_task.as_ref().filter(|t|!t.gate.read_only){task.cancel();}
        }
        let denied=match &action{
            Action::Logout(..)=>"Mật khẩu xác nhận không đúng. Phiên Agent vẫn được giữ nguyên.",
            Action::Exit(..)=>"Mật khẩu xác nhận không đúng. Agent vẫn tiếp tục chạy.",
            Action::UnlockWeb(..)|Action::StopWeb(..)|Action::ResetWeb(..)=>"Không xác minh được mật khẩu hoặc điều kiện thao tác. Web hiện tại vẫn được giữ nguyên.",
            Action::BulkApply(..)=>"Không xác minh được mật khẩu hoặc điều kiện thu hồi. Không gửi yêu cầu Kích toàn bộ user.",
            _=>error_text(&Error::VerificationDenied),
        };
        let (result,ok_text,close)=match action{
            Action::Restore=>(runtime.restore().map(|_|()),"Đã kiểm tra phiên lưu trên máy.",false),
            Action::Code(user)=>(runtime.request_code(&user),"Đã gửi mật khẩu một lần tới email quản trị. Hãy dùng mã mới nhất.",false),
            Action::Login(user,password)=>{
                // Never reuse an unverified Host from a revoked account.
                let result=if runtime.session().is_none(){business.revoke_local();stop_web(&mut web)}else{Ok(())}.and_then(|_|runtime.login(&user,&password.0,None,|_|{
                    let (reply,answer)=mpsc::channel();
                    notify(&tx,window,Event::Conflict(reply))&&
                        answer.recv_timeout(Duration::from_secs(180)).unwrap_or(false)
                }));
                (result,"Đã xác minh phiên Agent.",false)
            },
            Action::Logout(password)=>(runtime.logout_after(&password.0,|r|business.stop(r).and_then(|_|stop_web(&mut web))),"Đã đăng xuất Agent.",false),
            Action::Exit(password)=>(runtime.verify_action(&password.0).and_then(|_|business.stop(&mut runtime)).and_then(|_|stop_web(&mut web)),"Đã xác minh thoát Agent.",true),
            Action::OpenWeb=>{
                let result=if business.route_blocked()||web.is_some(){Err(Error::BrowserUnavailable)}else{
                    WebSession::open(&mut runtime).and_then(|w|{
                        let shown=w.window();web=Some(w);business.suppressed=false;
                        if !notify(&tx,window,Event::WebOpened(shown,true)){return Err(Error::BrowserUnavailable);}
                        Ok(())
                    })
                };
                (result,"Đã mở Web Agent ở chế độ bảo vệ.",false)
            },
            Action::CheckWeb=>match if business.route_blocked(){Err(Error::BrowserUnavailable)}else{web.as_mut().ok_or(Error::BrowserUnavailable).and_then(|w|w.probe(&mut runtime))}{
                Ok(status)=>(Ok(()),status.text(),false),Err(e)=>(Err(e),"",false)
            },
            Action::ProtectWeb=>(web.as_mut().ok_or(Error::BrowserUnavailable).and_then(WebSession::protect),"Đã bảo vệ Web Agent.",false),
            Action::UnlockWeb(password)=>(if business.route_blocked(){Err(Error::BrowserUnavailable)}else{web.as_mut().ok_or(Error::BrowserUnavailable).and_then(|w|w.unlock(&mut runtime,&password.0))},"Đã xác minh mở khóa Web Agent.",false),
            Action::StopWeb(password)=>(runtime.verify_action(&password.0).and_then(|_|stop_web(&mut web)).map(|_|{business.suppressed=true;}),"Đã tắt Web Agent.",false),
            Action::ToggleWebMonitor=>{
                let result=if !RELEASE_PARITY_READY{Err(Error::NotAuthenticated)}else{runtime.require_current().and_then(|_|{
                    let s=runtime.session().ok_or(Error::NotAuthenticated)?;
                    monitor.toggle(s,runtime.instance_id(),runtime.usage_cache_dir(),&log).map_err(|_|Error::LocalStorage)
                })};
                let _=notify(&tx,window,Event::WebMonitor(monitor.control()));
                (result,"Đã xác minh cài đặt giám sát Web Agent.",false)
            },
            Action::ResetWeb(proof)=>{
                let result=if storage_scan.as_ref().is_some_and(|t|!t.is_finished())||update.task.is_some()||update.ready.is_some(){Err(Error::LocalStorage)}
                    else{reset_browser_profile(&mut runtime,&mut business,&mut web,&proof,&tx,window)};
                (result,"Đã xóa dữ liệu Web Agent Rust và mở phiên mới. Đăng nhập WMS lại.",false)
            },
            Action::StorageMove(target)=>{
                let result=if storage_scan.as_ref().is_some_and(|t|!t.is_finished())||update.task.is_some()||update.ready.is_some(){Err(Error::LocalStorage)}
                    else{move_browser_storage(&mut runtime,&mut business,&mut web,&target,&tx,window)};
                let message=match &result{
                    Ok(true)=>"Đã chuyển và xác minh dữ liệu Web Agent Rust.",
                    Ok(false)=>"Đã giữ nguyên nơi lưu hoặc chuyển xong; bản sao cũ được giữ để tránh mất dữ liệu.",
                    Err(_)=>"Không hoàn tất đổi nơi lưu; kiểm tra trạng thái Web Agent trước khi thao tác."
                };
                (result.map(|_|()),message,false)
            },
            Action::ManualSearch(raw)=>{
                rows.clear();
                let mut message="Đã tìm PickList; chọn dòng cần xác nhận.";
                let result=(||{
                    if business.route_blocked(){return Err(Error::BrowserUnavailable);}
                    let terms=supra_agent_core::confirm_search::manual_terms(&raw).ok_or(Error::BrowserUnavailable)?;
                    let w=web.as_mut().ok_or(Error::BrowserUnavailable)?;
                    let selection=w.manual_search(&mut runtime,&terms)?;
                    if let Some(b)=business.owner.as_mut(){runtime.record_manual_activity(b,false);}
                    message=if selection.overflow{"Có hơn 50 kết quả; nhập thêm số để thu hẹp."}
                    else if selection.ambiguous>0{"Có từ khóa khớp nhiều PickList; chọn đúng mã đầy đủ."}
                    else if selection.codes.is_empty(){"Không tìm thấy PickList phù hợp."}
                    else if selection.missing>0{"Một số từ khóa không có kết quả; không tự xác nhận."}
                    else if selection.auto.is_some(){"Đã xử lý kết quả duy nhất; xem trạng thái từng dòng."}
                    else{"Đã tìm PickList; chọn dòng cần xác nhận."};
                    rows=selection.codes.into_iter().map(|c|(c,"READY")).collect();
                    if let Some(b)=business.owner.as_mut(){runtime.record_manual_activity(b,true);}
                    if let Some(code)=selection.auto{
                        let index=rows.iter().position(|(c,_)|*c==code).ok_or(Error::BrowserUnavailable)?;
                        manual_rows_confirm(&mut runtime,&mut web,&mut rows,Some(index))?;
                    }
                    Ok(())
                })();
                (result,message,false)
            },
            Action::ManualConfirm(selected)=>{
                let valid=selected.as_ref().is_none_or(|(i,code)|rows.get(*i).is_some_and(|(current,status)|current==code&&*status=="READY"));
                let result=if business.route_blocked()||!valid{Err(Error::BrowserUnavailable)}else{manual_rows_confirm(&mut runtime,&mut web,&mut rows,selected.map(|(i,_)|i))};
                (result,"Đã xử lý các PickList đã chọn. Xem kết quả từng dòng.",false)
            },
            Action::SkuRefresh=>(business.sku_start(&mut runtime,&mut web,&tx,window,None,true,false,wake.clone()),"Đã bắt đầu kiểm tra trạng thái SKU.",false),
            Action::SkuManual(proof)=>(business.sku_start(&mut runtime,&mut web,&tx,window,Some(proof),false,false,wake.clone()),"Đã bắt đầu cập nhật SKU.",false),
            Action::Schedule(action)=>{
                let local=local_proof(web.as_ref().is_some_and(WebSession::operational_ready),
                    web.as_ref().is_some_and(WebSession::protected),false);
                let result=if !RELEASE_PARITY_READY{Err(Error::BrowserUnavailable)}else{
                    business.owner.as_mut().ok_or(Error::NotAuthenticated)
                        .and_then(|b|runtime.schedule_action(b,action,local,generation))
                        .and_then(|accepted|if accepted{Ok(())}else{Err(Error::BrowserUnavailable)})
                };
                business.next_ha=Instant::now();
                (result,"Đã xác nhận lịch vận hành chung.",false)
            },
            Action::PickerUnlock(key)=>{
                let result=business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_unlock(b,&key,wake.clone())).and_then(|ok|if ok{Ok(())}else{Err(Error::VerificationDenied)});
                (result,"Đã gửi yêu cầu mở khóa Picker.",false)
            },
            Action::PickerKick(target)=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){
                    config().ok_or(Error::VerificationDenied).and_then(|(_,gateway)|business.owner.as_mut().ok_or(Error::NotAuthenticated)
                        .and_then(|b|runtime.start_picker_kick(b,target,gateway,wake.clone())))
                }else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang yêu cầu máy chủ thu hồi đúng phiên PDA.",false)
            },
            Action::PickerContact(targets,kind)=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_contact(b,targets,kind,wake.clone()))}else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang gửi liên hệ Picker.",false)
            },
            Action::RemoteIssue(target,action,mut proof)=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){
                    let proof=auth::RemoteProof::new(std::mem::take(&mut proof.0));
                    business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_remote_issue(b,target,action,proof,wake.clone()))
                }else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang xác thực và gửi lệnh tới đúng phiên đích.",false)
            },
            Action::BulkPreview=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_bulk_preview(b,wake.clone()))}else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang kiểm tra số Picker từ máy chủ.",false)
            },
            Action::BulkApply(count,proof)=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_bulk_apply(b,count,&proof.0,wake.clone()))}else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang yêu cầu máy chủ thu hồi toàn bộ phiên Picker Android.",false)
            },
            Action::CallResolve(call)=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_call_close(b,Some(call),wake.clone()))}else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang kết thúc cuộc gọi đã chọn.",false)
            },
            Action::CallClose=>{
                let result=if RELEASE_PARITY_READY&&!business.route_blocked(){business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_call_close(b,None,wake.clone()))}else{Err(Error::VerificationDenied)};
                if result.is_ok(){let _=notify(&tx,window,Event::PickerKickBusy(true));}
                (result,"Đang kết thúc yêu cầu gọi Picker còn hiệu lực.",false)
            },
            Action::RosterRefresh=>{
                let result=if RELEASE_PARITY_READY{business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.start_roster_refresh(b,wake.clone()))}else{Err(Error::VerificationDenied)};
                if result.is_ok(){business.roster_busy=true;let _=notify(&tx,window,Event::RosterBusy(true));}
                (result,"Đang làm mới danh sách từ 4 nguồn.",false)
            },
            Action::HandoffRefresh=>{
                let local=local_proof(web.as_ref().is_some_and(WebSession::operational_ready),web.as_ref().is_some_and(WebSession::protected),false);
                let result=business.owner.as_ref().ok_or(Error::NotAuthenticated).and_then(|b|runtime.discover_handoff(b,local)).map(|rows|{
                    let rows=rows.into_iter().map(|v|(v.presence.instance,format!("{} · {}",v.machine,v.user))).collect();
                    let _=notify(&tx,window,Event::HandoffChoices(rows));
                });(result,"Đã kiểm tra Agent đích đang sẵn sàng.",false)
            },
            Action::HandoffSend(target)=>{
                let local=local_proof(web.as_ref().is_some_and(WebSession::operational_ready),web.as_ref().is_some_and(WebSession::protected),false);
                let result=business.owner.as_mut().ok_or(Error::NotAuthenticated).and_then(|b|runtime.request_handoff(b,&target,local,&generation()));
                (result,"Đã gửi yêu cầu; chờ máy đích xác nhận PRIMARY.",false)
            },
            Action::NetworkRefresh=>{business.network_refresh(runtime.usage_cache_dir());(Ok(()),"Đã yêu cầu kiểm tra lại kết nối.",false)},
            Action::NetworkProfiles=>{
                let result=if runtime.session().is_some()&&business.sku_task.is_none(){
                    windows_network::saved_profiles().and_then(|saved|windows_network::Profiles::load(runtime.usage_cache_dir()).map(|p|(saved,p)))
                        .map_err(|_|Error::LocalStorage).and_then(|(saved,p)|if notify(&tx,window,Event::NetworkProfiles(saved,p)){Ok(())}else{Err(Error::LocalStorage)})
                }else{Err(Error::NotAuthenticated)};
                (result,"Chọn mạng Windows đã lưu; không nhập mật khẩu Wi-Fi.",false)
            },
            Action::NetworkSave(p,request_id)=>{
                let result=if runtime.session().is_some()&&business.sku_task.is_none(){p.save(runtime.usage_cache_dir()).map_err(|_|Error::LocalStorage)}else{Err(Error::NotAuthenticated)};
                let _=notify(&tx,window,Event::NetworkSaved(request_id,result.is_ok()));
                (result,"Đã lưu danh sách Wi-Fi của Agent Rust.",false)
            },
            Action::NetworkTest=>(business.sku_start(&mut runtime,&mut web,&tx,window,None,true,true,wake.clone()),"Đang kiểm tra kết nối Worker.",false),
            Action::VpsDecision(..)|Action::UsageFetch(..)|Action::UsageExport(..)|Action::UsageExportDone(..)|Action::UsageDone(..)|Action::UsageCacheDone(..)|Action::UpdateCheck|Action::UpdateCancel|Action::UpdateDone(..)|Action::UpdateApply|Action::StorageMeasure|Action::WebRepair|Action::LogSend|Action::SupportSend|Action::SupportDone{..}|Action::VisualDiagnostic(..)|Action::BusinessWake|Action::Shutdown|Action::CrashShutdown=>unreachable!(),
        };
        log.record(log_code,if result.is_ok(){1}else{0});
        if schedule_boundary&&result.is_ok(){delivery.seal_local(&log,"checkpoint");}
        if result.is_err(){log.record(LogCode::ActionFailed,1);}
        if result.is_ok()&&authenticating&&runtime.session().is_some(){business.new_session();usage.last_boundary=None;usage.restore_pending=true;}
        if browser_change{business.changed_browser();}
        let status=if result.as_ref().err().is_some_and(definitive){
            delivery.cancel();log.record(LogCode::SessionRevoked,1);business.revoke_local();
            if let Some(w)=web.as_mut(){let _=w.protect();}
            let stopped=stop_web(&mut web).is_ok();
            let cleared=runtime.expire_local().is_ok();
            if stopped&&cleared{"Phiên Agent đã bị thay thế hoặc không còn hợp lệ. Vui lòng đăng nhập lại."}
            else{"Phiên đã mất quyền. Chưa xác minh dọn dẹp cục bộ; không thể tiếp tục nghiệp vụ."}
        }else{match &result{
            Ok(())=>ok_text,
            Err(_) if profile_reset&&business.storage_hold=>"Không hoàn tất xóa phiên Web. Dữ liệu có thể đã bị xóa; nghiệp vụ được giữ tạm dừng.",
            Err(_) if storage_change&&business.storage_hold=>"Không xác minh đổi nơi lưu. Đã giữ trạng thái tạm dừng nghiệp vụ; kiểm tra và khởi động lại Agent.",
            Err(_) if storage_change=>"Không hoàn tất đổi nơi lưu Web Agent. Kiểm tra thư mục đích hoặc thử lại khi Agent rảnh.",
            Err(Error::VerificationDenied)=>denied,
            Err(e)=>error_text(e)
        }};
        let authenticated=runtime.session().is_some();
        if roster_action&&authenticated&&result.is_err(){let _=notify(&tx,window,Event::RosterNotice(status.into()));}
        if authenticating||was_authenticated!=authenticated{
            supra_agent_core::connection_diagnostics::flush(&log);supra_agent_core::connection_diagnostics::reset();
            monitor.sync(runtime.session(),runtime.instance_id(),runtime.usage_cache_dir());
            let _=notify(&tx,window,Event::WebMonitor(monitor.control()));
        }
        if (was_authenticated&&!authenticated)||(close&&result.is_ok()){
            if watchdog.disarm().is_err(){log.record(LogCode::ActionFailed,1);}watchdog_next=Instant::now();
            delivery.cancel();delivery.seal_local(&log,"session");
        }
        if !authenticated||web.as_ref().is_none_or(|w|!w.protected()){rows.clear();}
        if !notify(&tx,window,Event::ManualRows(rows.clone())){break;}
        let user=runtime.session().map(|s|s.login_name.clone());
        let web_open=web.is_some();let web_locked=web.as_ref().is_none_or(WebSession::protected);
        if !notify(&tx,window,Event::Finished{authenticated,user,status,close:close&&result.is_ok(),web_open,web_locked}){break;}
        if close&&result.is_ok(){break;}
        if RELEASE_PARITY_READY&&authenticating&&!startup_repair_checked{
            startup_repair_checked=true;
            // v195 StartupSequence checks the browser bundle once. In v2 the
            // signed setup already includes a version-pinned pair; avoid a
            // redundant download when it is installed. A repair staged at
            // startup requires an explicit apply, because it restarts v2.
            if !business.storage_hold&&std::env::var_os("LOCALAPPDATA").map(PathBuf::from).is_some_and(|b|!supra_agent_core::distribution::web_bundle_available(&b)){
                update.check(business.network.as_ref().map_or(Mode::Unknown,|n|n.mode()),&usage_commands,&tx,window,true,false);
            }
        }
        if RELEASE_PARITY_READY&&result.is_ok()&&(authenticating||storage_change||profile_reset){let _=usage_commands.send(Action::StorageMeasure);}
        if RELEASE_PARITY_READY&&authenticated{if usage.restore_pending{usage.restore(&mut runtime,&usage_commands,&tx,window);}wake();}
    }
    }));
    if crash_exit||worker_result.is_err(){
        // Fatal worker/UI exit is local-only: no new network upload or
        // uncertain remote release. Leave a crash bundle and no clean marker.
        delivery.cancel();delivery.seal_crash(&log);
        storage_cancel.store(true,Ordering::Release);if let Some(t)=storage_scan.take(){let _=t.join();}
        business.revoke_local();let _=stop_web(&mut web);
        if worker_result.is_err(){let _=notify(&tx,window,Event::Finished{authenticated:false,user:None,
            status:"Agent gặp lỗi nội bộ, đã dừng nghiệp vụ.",close:true,web_open:false,web_locked:true});}
        return Err(io::Error::other("AGENT_WORKER_CRASH"));
    }
    // Stop all producers before the final ordered log seal. Do not delete the
    // stored actor on protected exit: v195 preserves it for next startup.
    let guard_ok=watchdog.disarm().is_ok()||watchdog.planned_exit().is_ok();
    storage_cancel.store(true,Ordering::Release);
    let scan_ok=storage_scan.take().is_none_or(|t|t.join().is_ok());
    delivery.cancel();
    update.cancel_download();update.complete();usage.complete();
    let business_ok=runtime.session().is_none()||business.stop(&mut runtime).is_ok();
    business.revoke_local();let web_ok=stop_web(&mut web).is_ok();
    supra_agent_core::connection_diagnostics::flush(&log);supra_agent_core::connection_diagnostics::reset();
    let clean=guard_ok&&scan_ok&&business_ok&&web_ok;
    if clean{delivery.seal_planned_exit(&log);}else{log.record(LogCode::ActionFailed,1);delivery.seal_crash(&log);}
    drop(delivery);
    log.finish()?;
    if clean{Ok(())}else{Err(io::Error::other("AGENT_SHUTDOWN_UNVERIFIED"))}
}
struct Controls{title:H,sidebar_version:H,quick_title:H,quick_network:H,quick_log:H,compact_agent:H,compact_pick:H,compact_resources:H,compact_page:Cell<u8>,agent_panel:Cell<bool>,manual_on_overview:Cell<bool>,desktop_panel:Cell<bool>,web_tools:H,web_title:H,web_empty:H,heading:H,user_label:H,user:H,password_label:H,password:H,
    login:H,code:H,logout:H,exit:H,exit_menu:H,handoff_nav:H,background:H,nav_up:H,nav_down:H,status:H,runtime:H,overview_tab:H,web_tab:H,
    web_open:H,web_check:H,web_protect:H,web_stop:H,web_reset:H,web_monitor:H,storage_open:H,storage_move:H,storage_refresh:H,storage_size:H,repair_button:H,viewport:H,
    manual_tab:H,manual_label:H,manual_status:H,manual_bulk:Cell<bool>,manual_query:H,manual_search:H,manual_rows:H,manual_confirm:H,manual_all:H,manual_prev:H,manual_next:H,manual_page_text:H,
    sku_tab:H,sku_refresh:H,sku_run:H,sku_rows:H,sku_manual_grid:H,sku_manual_label:H,sku_context:H,sku_progress:H,sku_summary:H,network:H,network_refresh:H,network_config:H,network_test:H,pda_tab:H,pda_refresh:H,pda_kick:H,pda_close:H,pda_call:H,pda_chat:H,pda_message:H,pda_resolve:H,pda_bulk:H,pda_bulk_proof:H,pda_remote:H,pda_rows:H,roster_toolbar:H,roster_offset:Cell<i32>,roster_filters:[H;5],roster_filter:Cell<usize>,roster_group:H,roster_privileged:Cell<bool>,roster_search:H,roster_summary:H,overview_fleet:H,roster_notices:[H;ROSTER_NOTICE_COUNT],shift_tab:H,shift_status:H,shift_yes:H,shift_no:H,shift_extend:H,shift_cancel:H,shift_early:H,handoff_label:H,handoff_rows:H,handoff_refresh:H,handoff_send:H,history_tab:H,history_status:H,history_grid:H,log_status:H,log_open:H,log_send:H,log_support:H,lock_tab:H,lock_status:H,lock_grid:H,lock_unlock:H,performance_tab:H,desktop_title:H,desktop_interval:H,desktop_values:H,desktop_chart:H,usage_tab:H,usage_range:H,usage_refresh:H,usage_export_mode:H,usage_export:H,usage_status:H,usage_local:H,usage_grid:H,usage_cards:H,usage_details:H,update_button:H,autostart:H,theme_label:H,theme_track:H,theme_caption:H,theme_icons:H}
fn child(parent:H,instance:H,class:&str,title:&str,id:u16,style:u32,ex:u32)->io::Result<H>{
    let style=if class=="BUTTON"&&id!=ID_AUTOSTART{style|0x0b}else if class=="COMBOBOX"{style|0x10|0x200}else{style};
    let hwnd=unsafe{CreateWindowExW(ex,wide(class).as_ptr(),wide(title).as_ptr(),
        WS_CHILD|WS_VISIBLE|style,0,0,1,1,parent,id as usize as H,instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    unsafe{SendMessageW(hwnd,WM_SETFONT,agent_theme::font(hwnd) as usize,1);}
    Ok(hwnd)
}
// The v195 roster toolbar is one clipped, horizontally scrollable row.
// Its child controls retain their original IDs and command routing.
const ROSTER_TOOLBAR_CLASS:&str="SupraInventoryRustRosterToolbar";
unsafe extern "system" fn roster_toolbar_proc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    if let Some(result)=agent_theme::message(hwnd,msg,w,l,false){return result;}
    let root=GetAncestor(hwnd,2);
    match msg{
        WM_COMMAND=>SendMessageW(root,msg,w,l),
        WM_HSCROLL if l==0=>SendMessageW(root,msg,w,hwnd as isize),
        _=>DefWindowProcW(hwnd,msg,w,l),
    }
}
fn register_roster_toolbar(instance:H)->io::Result<()>{
    let name=wide(ROSTER_TOOLBAR_CLASS);
    let class=WndClass{style:3,proc:Some(roster_toolbar_proc),cls_extra:0,wnd_extra:0,instance,icon:ptr::null_mut(),cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},background:6usize as H,menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{Err(io::Error::last_os_error())}else{Ok(())}
}
// Owned proof window; keep worker events flowing without a nested loop.
const PROOF_CLASS:&str="SupraInventoryRustV2ActionProof";
#[derive(Clone,Copy)]
enum ProofKind{Logout,Exit,UnlockWeb,StopWeb,ResetWeb,Sku,Bulk(usize),RosterRemote,RosterChoice,RosterChat}
impl ProofKind{
    fn title(self)->&'static str{match self{Self::Logout=>"Đăng xuất Agent",Self::Exit=>"Tắt SUPRA Inventory Agent",Self::UnlockWeb=>"Hiện Web Confirm",Self::StopWeb=>"Tắt Web Confirm",Self::ResetWeb=>"Xác nhận xóa phiên Web",Self::Sku=>"Xác nhận cập nhật SKU",Self::Bulk(_)=>"Xác nhận Kích toàn bộ user",Self::RosterRemote=>"Xác thực Agent",Self::RosterChoice=>"Liên hệ Picker",Self::RosterChat=>"Gửi thông báo tới Picker"}}
    fn message(self)->&'static str{match self{
        Self::Logout=>"Nhập mật khẩu xác nhận. admin/tamnv2 dùng mã một lần hoặc mật khẩu khẩn cấp; VPS chỉ dùng mã một lần.",
        Self::Exit=>"Nhập mật khẩu xác nhận để tắt Agent. admin/tamnv2 dùng mã một lần hoặc mật khẩu khẩn cấp; VPS chỉ dùng mã một lần.",
        Self::UnlockWeb=>"Nhập mật khẩu Agent hiện tại để hiện Web Confirm.",
        Self::StopWeb=>"Web Confirm đang phục vụ xử lý PickList. Nhập mật khẩu Agent hiện tại để tắt có chủ đích.",
        Self::ResetWeb=>"Nhập mật khẩu Agent hiện tại để xác nhận xóa phiên Web.",
        Self::Sku=>"Nhập mật khẩu Agent hiện tại. Tài khoản đặc quyền dùng mã xác thực theo quy định. Worker xác minh trước khi cập nhật SKU.",
        Self::Bulk(_)=>"Nhập mật khẩu Agent hiện tại để xác nhận thao tác phá huỷ này.",
        Self::RosterRemote=>"Nhập mật khẩu hoặc mã một lần của Agent để thực hiện thao tác trên đúng phiên đã chọn.",
        Self::RosterChoice=>"Chọn cách liên hệ Picker:",
        Self::RosterChat=>"Tối đa 200 ký tự. Picker bấm Xác nhận để đóng cảnh báo; không gửi ACK về Agent.",
    }}
    fn confirm_label(self)->&'static str{match self{Self::Logout=>"Đăng xuất",Self::Exit=>"Tắt Agent",Self::UnlockWeb=>"Hiện Web",Self::StopWeb=>"Tắt Web",Self::RosterChoice=>"Gửi nội dung chat",Self::RosterChat=>"Gửi",_=>"Xác nhận"}}
    fn action(self,proof:SecretText)->Option<Action>{Some(match self{Self::Logout=>Action::Logout(proof),Self::Exit=>Action::Exit(proof),Self::UnlockWeb=>Action::UnlockWeb(proof),Self::StopWeb=>Action::StopWeb(proof),Self::ResetWeb=>Action::ResetWeb(proof),Self::Sku=>Action::SkuManual(proof),Self::Bulk(n)=>Action::BulkApply(n,proof),Self::RosterRemote|Self::RosterChoice|Self::RosterChat=>return None})}
}
enum RosterPrompt{ChoiceSingle(supra_agent_core::picker_admin::Target),ChoiceGroup(Vec<supra_agent_core::picker_admin::Target>),Remote(supra_agent_core::remote_control::Target,Option<supra_agent_core::remote_control::Action>),Chat(supra_agent_core::picker_admin::Target),GroupChat(Vec<supra_agent_core::picker_admin::Target>)}
struct ProofPopup{hwnd:H,owner:H,edit:H,yes:H,no:H,counter:H,kind:ProofKind,user:String}
thread_local!{
    static PROOF_UI:RefCell<Option<ProofPopup>>=const{RefCell::new(None)};
    static PROOF_READY:RefCell<Option<(String,ProofKind,SecretText)>>=const{RefCell::new(None)};
}
fn proof_open()->bool{PROOF_UI.with(|s|s.borrow().is_some())||PROOF_READY.with(|s|s.borrow().is_some())}
fn complete_proof(proof:Option<SecretText>){
    let p=PROOF_UI.with(|s|s.borrow_mut().take());
    if let Some(p)=p{
        if !matches!(p.kind,ProofKind::RosterChoice){text(p.edit,"");}
        if let Some(proof)=proof{PROOF_READY.with(|s|*s.borrow_mut()=Some((p.user,p.kind,proof)));}
        unsafe{DestroyWindow(p.hwnd);if IsWindow(p.owner)!=0{EnableWindow(p.owner,1);SetForegroundWindow(p.owner);PostMessageW(p.owner,WM_WORKER,0,0);}}
    }
}
fn finish_proof(confirm:bool){
    if !confirm{complete_proof(None);return;}
    let p=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit,p.kind)));
    let Some((hwnd,edit,kind))=p else{return;};
    if matches!(kind,ProofKind::RosterChoice){complete_proof(Some(SecretText("chat".into())));return;}
    let chat=matches!(kind,ProofKind::RosterChat);
    let p=SecretText(read_text(edit,if chat{200}else{1024}));
    if chat{
        if !supra_agent_core::picker_admin::valid_message(p.0.trim()){
            unsafe{MessageBoxW(hwnd,wide("Nhập nội dung từ 1 đến 200 ký tự.").as_ptr(),wide("Nội dung chưa hợp lệ").as_ptr(),0x40);SetFocus(edit);}return;
        }
    }else if p.0.is_empty(){unsafe{SetFocus(edit);}return;}
    complete_proof(Some(p));
}
fn refresh_chat_counter(){
    let controls=PROOF_UI.with(|s|s.borrow().as_ref().filter(|p|matches!(p.kind,ProofKind::RosterChat)).map(|p|(p.edit,p.counter)));
    if let Some((edit,counter))=controls{
        let n=unsafe{GetWindowTextLengthW(edit)}.max(0);
        text(counter,&format!("{n} / 200"));
    }
}
fn cancel_proof(){PROOF_READY.with(|s|{s.borrow_mut().take();});finish_proof(false);}
unsafe extern "system" fn proof_proc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    if let Some(result)=agent_theme::message(hwnd,msg,w,l,false){return result;}
    match msg{
        WM_CLOSE=>{finish_proof(false);return 0;},
        WM_COMMAND=>{match (w&0xffff)as u16{
            1=>finish_proof(true),2=>finish_proof(false),
            3=>{
                let choice=PROOF_UI.with(|s|s.borrow().as_ref().is_some_and(|p|matches!(p.kind,ProofKind::RosterChoice)));
                if choice&&(w>>16)==0{complete_proof(Some(SecretText("call".into())));}
                else if (w>>16)==0x0300{refresh_chat_counter();}
            },_=>{}
        }return 0;},
        WM_DESTROY=>{let p=PROOF_UI.with(|s|{let mut v=s.borrow_mut();if v.as_ref().is_some_and(|p|p.hwnd==hwnd){v.take()}else{None}});if let Some(p)=p{if IsWindow(p.owner)!=0{EnableWindow(p.owner,1);}}return 0;},
        _=>{}
    }
    DefWindowProcW(hwnd,msg,w,l)
}
fn register_proof(instance:H)->io::Result<()>{
    let name=wide(PROOF_CLASS);
    let c=WndClass{style:3,proc:Some(proof_proc),cls_extra:0,wnd_extra:0,instance,icon:ptr::null_mut(),cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},background:6usize as H,menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&c)}==0{Err(io::Error::last_os_error())}else{Ok(())}
}
fn show_proof(owner:H,user:String,kind:ProofKind)->io::Result<()>{show_proof_target(owner,user,kind,None)}
// v195 D119AgentFeatures.cs ShowPickerContactChoice / PromptPickerChatMessage.
// Keep the existing owner-modal message path and exact-session checks; the
// contact choice is a fixed UI decision, never an authentication credential.
fn show_proof_target(owner:H,user:String,kind:ProofKind,target:Option<&str>)->io::Result<()>{
    if proof_open(){return Err(io::Error::other("PROOF_ALREADY_OPEN"));}
    let instance=unsafe{GetModuleHandleW(ptr::null())};let dpi=unsafe{GetDpiForWindow(owner)}.max(96)as i32;let scale=|n:i32|n*dpi/96;
    let chat=matches!(kind,ProofKind::RosterChat);let choice=matches!(kind,ProofKind::RosterChoice);
    let style=0x00c80000;let ex=0x00000088;
    let (cw,ch)=if chat{(520,260)}else if choice{(470,190)}else{(440,186)};
    let mut client=Rect{left:0,top:0,right:scale(cw),bottom:scale(ch)};
    if unsafe{AdjustWindowRectEx(&mut client,style,0,ex)}==0{return Err(io::Error::last_os_error());}
    let (width,height)=(client.right-client.left,client.bottom-client.top);
    let mut parent=Rect::default();
    let (x,y)=if unsafe{IsWindowVisible(owner)!=0&&IsIconic(owner)==0&&GetWindowRect(owner,&mut parent)!=0}{
        (parent.left+(parent.right-parent.left-width)/2,parent.top+(parent.bottom-parent.top-height)/2)
    }else{unsafe{((GetSystemMetrics(0)-width).max(0)/2,(GetSystemMetrics(1)-height).max(0)/2)}};
    let hwnd=unsafe{CreateWindowExW(ex,wide(PROOF_CLASS).as_ptr(),wide(kind.title()).as_ptr(),style,x,y,width,height,owner,ptr::null_mut(),instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    let controls=(||->io::Result<(H,H,H,H)>{
        let label=|s:&str|child(hwnd,instance,"STATIC",s,0,0,0);
        let button=|s:&str,id:u16|child(hwnd,instance,"BUTTON",s,id,WS_TABSTOP,0);
        let place=|h:H,x:i32,y:i32,w:i32,hgt:i32|{unsafe{MoveWindow(h,scale(x),scale(y),scale(w),scale(hgt),1);}};
        if choice{
            let title=label(&format!("Chọn cách liên hệ {}:",target.unwrap_or("Picker")))?;
            let direct=button("Gọi thẳng về bàn CV",3)?;let chat=button(kind.confirm_label(),1)?;let no=button("Hủy",2)?;
            place(title,18,16,430,42);place(direct,18,72,205,44);place(chat,241,72,205,44);place(no,341,136,105,32);
            return Ok((direct,chat,no,ptr::null_mut()));
        }
        if chat{
            let title=label(&format!("Gửi nội dung tới {}",target.unwrap_or("Picker")))?;
            let note=label(kind.message())?;
            let edit=child(hwnd,instance,"EDIT","",3,WS_TABSTOP|0x00200000|0x1000|0x0040|0x0004,0x200)?;
            let counter=label("0 / 200")?;let yes=button(kind.confirm_label(),1)?;let no=button("Hủy",2)?;
            unsafe{SendMessageW(edit,EM_SETLIMITTEXT,200,0);}
            place(title,18,14,480,28);place(note,18,44,480,34);place(edit,18,84,480,92);place(counter,18,180,120,22);place(yes,286,212,100,34);place(no,398,212,100,34);
            return Ok((edit,yes,no,counter));
        }
        let note=label(kind.message())?;let account=label(&format!("Tài khoản Agent: {user}"))?;
        let edit=child(hwnd,instance,"EDIT","",3,WS_TABSTOP|0x80|0x20,0x200)?;
        let no=button("Hủy",2)?;let yes=button(kind.confirm_label(),1)?;
        unsafe{SendMessageW(edit,EM_SETLIMITTEXT,1024,0);}
        place(note,18,18,400,42);place(account,18,66,400,20);place(edit,18,90,400,27);place(no,232,136,88,32);place(yes,330,136,88,32);
        Ok((edit,yes,no,ptr::null_mut()))
    })();
    match controls{
        Ok((edit,yes,no,counter))=>{PROOF_UI.with(|s|*s.borrow_mut()=Some(ProofPopup{hwnd,owner,edit,yes,no,counter,kind,user}));unsafe{EnableWindow(owner,0);ShowWindow(hwnd,5);SetForegroundWindow(hwnd);SetFocus(edit);}Ok(())},
        Err(e)=>{unsafe{DestroyWindow(hwnd);}Err(e)}
    }
}

// E075: a wheel message follows the actual pointer, not keyboard focus.
// Native Usage has one independently scrollable viewport (cards or grid);
// its header is fixed, so no second outer scroll container is introduced.
fn usage_wheel_route(point:&Point,page:&Rect,viewport:&Rect)->Option<bool>{
    let inside=|r:&Rect|point.x>=r.left&&point.x<r.right&&point.y>=r.top&&point.y<r.bottom;
    if !inside(page){None}else{Some(inside(viewport))}
}
fn route_usage_wheel(msg:&Msg)->bool{
    if msg.msg!=0x020a||(msg.w>>16)as i16==0{return false;}
    let controls=STATE.with(|slot|slot.borrow().as_ref().filter(|s|s.usage_tab&&s.usage_allowed)
        .map(|s|(s.controls.usage_range,s.controls.usage_export_mode,
            if s.usage_details{s.controls.usage_grid}else{s.controls.usage_cards})));
    let Some((range,export,viewport))=controls else{return false;};
    // Do not intercept modal/foreign windows or a deliberately opened combo.
    // Drop the State borrow before sending a message that may re-enter Win32.
    unsafe{
        let root=GetAncestor(viewport,2);
        if root.is_null()||GetAncestor(msg.hwnd,2)!=root||IsWindowEnabled(root)==0||
            IsWindowVisible(viewport)==0{return false;}
        if SendMessageW(range,0x0157,0,0)!=0||SendMessageW(export,0x0157,0,0)!=0{return false;}
        let mut point=Point::default();
        if GetCursorPos(&mut point)==0{return false;}
        let hovered=WindowFromPoint(Point{x:point.x,y:point.y});
        if hovered.is_null()||GetAncestor(hovered,2)!=root{return false;}
        let mut view=Rect::default();let mut header=Rect::default();
        if GetWindowRect(viewport,&mut view)==0||GetWindowRect(range,&mut header)==0{return false;}
        let page=Rect{left:view.left,top:header.top,right:view.right,bottom:view.bottom};
        match usage_wheel_route(&point,&page,&view){
            Some(true)=>{SendMessageW(viewport,msg.msg,msg.w,msg.l);true},
            Some(false)=>true, // fixed header: never change an unfocused combo or background tab
            None=>false,
        }
    }
}

fn route_sidebar_wheel(msg:&Msg)->bool{
    if msg.msg!=0x020a||(msg.w>>16)as i16==0{return false;}
    let handles=STATE.with(|slot|slot.borrow().as_ref().map(|s|(s.controls.nav_up,s.controls.nav_down,
        s.controls.nav_buttons(s.authenticated,!s.lock_rows.is_empty(),s.usage_allowed))));
    let Some((up,down,rows))=handles else{return false;};
    unsafe{
        if IsWindowVisible(up)==0{return false;}
        let root=GetAncestor(up,2);
        if root.is_null()||GetAncestor(msg.hwnd,2)!=root||IsWindowEnabled(root)==0{return false;}
        let Some(first)=rows.into_iter().find(|h|IsWindowVisible(*h)!=0)else{return false;};
        let mut point=Point::default();let mut a=Rect::default();let mut b=Rect::default();
        if GetCursorPos(&mut point)==0||GetWindowRect(first,&mut a)==0||GetWindowRect(down,&mut b)==0{return false;}
        if point.x<a.left||point.x>=b.right||point.y<a.top||point.y>=b.bottom{return false;}
        let hovered=WindowFromPoint(point);if hovered.is_null()||GetAncestor(hovered,2)!=root{return false;}
        let (button,id)=if (msg.w>>16)as i16>0{(up,ID_NAV_UP)}else{(down,ID_NAV_DOWN)};
        if IsWindowEnabled(button)!=0{PostMessageW(root,WM_COMMAND,id as usize,0);}true
    }
}
fn proof_tab_index(index:usize,reverse:bool)->usize{(index+if reverse{2}else{1})%3}
fn proof_key(msg:&Msg)->bool{
    if msg.msg!=0x0100{return false;}
    let p=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit,p.yes,p.no,p.kind)));
    let Some((hwnd,edit,yes,no,kind))=p else{return false;};
    if ![hwnd,edit,yes,no].contains(&msg.hwnd){return false;}
    let chat=matches!(kind,ProofKind::RosterChat);let choice=matches!(kind,ProofKind::RosterChoice);
    match msg.w{
        13=>{
            if chat&&msg.hwnd==edit{return false;} // newline; never submit multiline chat implicitly
            if choice{
                if msg.hwnd==edit{complete_proof(Some(SecretText("call".into())));}
                else if msg.hwnd==yes{finish_proof(true);}
                else if msg.hwnd==no{finish_proof(false);}
            }else if chat{
                if msg.hwnd==yes{finish_proof(true);}else if msg.hwnd==no{finish_proof(false);}
            }else{finish_proof(msg.hwnd!=no);}
            true
        },
        27=>{finish_proof(false);true},
        9=>{
            let order=if chat||choice{[edit,yes,no]}else{[edit,no,yes]};let i=order.iter().position(|h|*h==msg.hwnd).unwrap_or(2);
            unsafe{SetFocus(order[proof_tab_index(i,GetKeyState(0x10)<0)]);}true
        },_=>false
    }
}

// Modeless native D169 consent; the main window and Confirm worker keep
// processing messages. No default decision on close, timeout or failure.
const CONSENT_CLASS:&str="SupraInventoryRustV2VpsConsent";
struct ConsentPopup{hwnd:H,yes:H,no:H,label:H,notice:Notice,tx:Sender<Action>}
thread_local!{static CONSENT_UI:RefCell<Option<ConsentPopup>>=const{RefCell::new(None)};}
fn close_consent(){
    let popup=CONSENT_UI.with(|slot|slot.borrow_mut().take());
    if let Some(p)=popup{unsafe{DestroyWindow(p.hwnd);}}
}
fn consent_result(id:&str,terminal:bool,message:&str){
    let handles=CONSENT_UI.with(|slot|slot.borrow().as_ref().filter(|p|p.notice.request_id==id)
        .map(|p|(p.yes,p.no,p.label,p.notice.expires_at_ms)));
    if let Some((yes,no,label,expires))=handles{
        if terminal||expires<=usage_guard::now_ms(){close_consent();}
        else{text(label,message);enabled(yes,true);enabled(no,true);}
    }
}
unsafe extern "system" fn consent_wndproc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    if let Some(result)=agent_theme::message(hwnd,msg,w,l,false){return result;}
    match msg{
        WM_CLOSE=>{close_consent();return 0;},
        WM_DESTROY=>{CONSENT_UI.with(|slot|{
            if slot.borrow().as_ref().is_some_and(|p|p.hwnd==hwnd){slot.borrow_mut().take();}
        });return 0;},
        WM_COMMAND=>{
            let decision=match (w&0xffff) as u16{ID_VPS_APPROVE=>Decision::Approve,ID_VPS_DEFER=>Decision::Defer,_=>return 0};
            let data=CONSENT_UI.with(|slot|slot.borrow().as_ref().filter(|p|p.hwnd==hwnd)
                .map(|p|(p.yes,p.no,p.label,p.notice.clone(),p.tx.clone())));
            if let Some((yes,no,label,n,tx))=data{
                if n.expires_at_ms<=usage_guard::now_ms(){close_consent();return 0;}
                enabled(yes,false);enabled(no,false);text(label,"Đang xác minh quyết định...");
                if tx.send(Action::VpsDecision(n.request_id,decision)).is_err(){close_consent();}
            }
            return 0;
        },
        _=>{},
    }
    DefWindowProcW(hwnd,msg,w,l)
}
fn register_consent(instance:H)->io::Result<()>{
    let name=wide(CONSENT_CLASS);
    let class=WndClass{style:3,proc:Some(consent_wndproc),cls_extra:0,wnd_extra:0,instance,
        icon:ptr::null_mut(),cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},
        background:6usize as H,menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{return Err(io::Error::last_os_error());}Ok(())
}
fn show_consent(main:H,notice:Notice,tx:Sender<Action>)->io::Result<()>{
    if notice.expires_at_ms<=usage_guard::now_ms(){return Ok(());}
    close_consent();
    let instance=unsafe{GetModuleHandleW(ptr::null())};
    let dpi=unsafe{GetDpiForWindow(main)}.max(96) as i32;
    let scale=|n:i32|n*dpi/96;let width=scale(540);let height=scale(220);
    let x=unsafe{(GetSystemMetrics(0)-width).max(0)/2};let y=unsafe{(GetSystemMetrics(1)-height).max(0)/2};
    let hwnd=unsafe{CreateWindowExW(0x00000088,wide(CONSENT_CLASS).as_ptr(),
        wide("VPS yêu cầu nhận lại Agent chính").as_ptr(),0x00c80000,x,y,width,height,
        main,ptr::null_mut(),instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    let controls=(||{
        let label=child(hwnd,instance,"STATIC","Agent VPS đã sẵn sàng và yêu cầu nhận lại PRIMARY.\r\nPRIMARY hiện tại do quản trị viên chỉ định thủ công.\r\nĐồng ý chỉ cấp phép chuyển khi PickList đang xử lý đã an toàn.",0,0,0)?;
        let yes=child(hwnd,instance,"BUTTON","Đồng ý",ID_VPS_APPROVE,WS_TABSTOP,0)?;
        let no=child(hwnd,instance,"BUTTON","Không",ID_VPS_DEFER,WS_TABSTOP,0)?;
        unsafe{
            MoveWindow(label,scale(18),scale(18),scale(485),scale(95),1);
            MoveWindow(yes,scale(276),scale(125),scale(105),scale(34),1);
            MoveWindow(no,scale(390),scale(125),scale(105),scale(34),1);
        }
        Ok::<_,io::Error>((label,yes,no))
    })();
    match controls{
        Ok((label,yes,no))=>{
            CONSENT_UI.with(|slot|*slot.borrow_mut()=Some(ConsentPopup{hwnd,yes,no,label,notice,tx}));
            agent_theme::apply_window(hwnd);unsafe{ShowWindow(hwnd,5);UpdateWindow(hwnd);}Ok(())
        },
        Err(e)=>{unsafe{DestroyWindow(hwnd);}Err(e)},
    }
}
// Owned modeless SKU approval; cancellation, close and session loss
// deny rather than implicitly approve. No modal main-window message loop.
const SKU_APPROVAL_CLASS:&str="SupraInventoryRustV2SkuApproval";
struct SkuApprovalPopup{hwnd:H,reply:Sender<bool>,network:bool}
thread_local!{static SKU_APPROVAL_UI:RefCell<Option<SkuApprovalPopup>>=const{RefCell::new(None)};}
fn close_sku_approval(approve:bool){
    let popup=SKU_APPROVAL_UI.with(|s|s.borrow_mut().take());
    if let Some(p)=popup{let _=p.reply.send(approve);unsafe{DestroyWindow(p.hwnd);}}
}
unsafe extern "system" fn sku_approval_wndproc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    if let Some(result)=agent_theme::message(hwnd,msg,w,l,false){return result;}
    match msg{
        WM_CLOSE=>{close_sku_approval(false);return 0;},
        0x0113 if w==1&&SKU_APPROVAL_UI.with(|s|s.borrow().as_ref().is_some_and(|p|p.hwnd==hwnd&&p.network))=>{close_sku_approval(true);return 0;},
        WM_DESTROY=>{KillTimer(hwnd,1);
            let p=SKU_APPROVAL_UI.with(|s|{let mut slot=s.borrow_mut();if slot.as_ref().is_some_and(|p|p.hwnd==hwnd){slot.take()}else{None}});
            if let Some(p)=p{let _=p.reply.send(false);}return 0;
        },
        WM_COMMAND=>{match (w&0xffff) as u16{ID_SKU_APPROVE=>close_sku_approval(true),ID_SKU_REJECT=>close_sku_approval(false),_=>{}}return 0;},
        _=>{}
    }
    DefWindowProcW(hwnd,msg,w,l)
}
fn register_sku_approval(instance:H)->io::Result<()>{
    let name=wide(SKU_APPROVAL_CLASS);
    let class=WndClass{style:3,proc:Some(sku_approval_wndproc),cls_extra:0,wnd_extra:0,instance,
        icon:ptr::null_mut(),cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},
        background:6usize as H,menu:ptr::null_mut(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{return Err(io::Error::last_os_error());}Ok(())
}
fn show_sku_approval(main:H,message:&str,reply:Sender<bool>)->io::Result<()>{show_sku_prompt(main,message,reply,false)}
fn show_sku_prompt(main:H,message:&str,reply:Sender<bool>,network:bool)->io::Result<()>{
    close_sku_approval(false);
    let instance=unsafe{GetModuleHandleW(ptr::null())};
    let dpi=unsafe{GetDpiForWindow(main)}.max(96) as i32;
    let scale=|n:i32|n*dpi/96;let width=scale(640);let height=scale(350);
    let x=unsafe{(GetSystemMetrics(0)-width).max(0)/2};let y=unsafe{(GetSystemMetrics(1)-height).max(0)/2};
    let hwnd=unsafe{CreateWindowExW(0x00000080,wide(SKU_APPROVAL_CLASS).as_ptr(),
        wide(if network{"Cập nhật SKU · Chuyển mạng"}else{"Xác nhận thay đổi SKU"}).as_ptr(),0x00c80000,x,y,width,height,main,ptr::null_mut(),instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    let created=(||{
        let content=child(hwnd,instance,"EDIT",message,0,WS_TABSTOP|0x00200000|0x0004|0x0800|0x0040,0x200)?;
        let yes=child(hwnd,instance,"BUTTON","Đồng ý",ID_SKU_APPROVE,WS_TABSTOP,0)?;
        let no=child(hwnd,instance,"BUTTON",if network{"Bỏ qua"}else{"Không"},ID_SKU_REJECT,WS_TABSTOP,0)?;
        unsafe{
            MoveWindow(content,scale(16),scale(16),scale(590),scale(230),1);
            MoveWindow(yes,scale(385),scale(260),scale(105),scale(34),1);
            MoveWindow(no,scale(500),scale(260),scale(105),scale(34),1);
        }Ok::<_,io::Error>(no)
    })();
    match created{
        Ok(no)=>{SKU_APPROVAL_UI.with(|s|*s.borrow_mut()=Some(SkuApprovalPopup{hwnd,reply,network}));
            if network&&unsafe{SetTimer(hwnd,1,60000,0)}==0{close_sku_approval(false);return Err(io::Error::last_os_error());}
            unsafe{ShowWindow(hwnd,5);SetFocus(no);UpdateWindow(hwnd);}Ok(())},
        Err(e)=>{unsafe{DestroyWindow(hwnd);}Err(e)}
    }
}
const NETWORK_EDITOR_CLASS:&str="SupraInventoryRustV2NetworkEditor";
struct NetworkEditor{hwnd:H,available:H,internet:H,office:H,info:H,save:H,saved:Vec<String>,profiles:windows_network::Profiles,tx:Sender<Action>,saving:Option<u64>}
static NETWORK_SAVE_ID:AtomicU64=AtomicU64::new(1);
thread_local!{static NETWORK_EDITOR:RefCell<Option<NetworkEditor>>=const{RefCell::new(None)};}
fn network_save_result(id:u64,saved:bool){
    let close=NETWORK_EDITOR.with(|s|{
        let mut slot=s.borrow_mut();let Some(p)=slot.as_mut()else{return false;};
        if p.saving!=Some(id){return false;}
        if saved{return true;}
        p.saving=None;enabled(p.save,true);
        text(p.info,"Không lưu được. Kiểm tra các Wi-Fi còn được Windows lưu và thử lại. Danh sách đang chỉnh được giữ nguyên.");
        false
    });
    if close{close_network_editor();}
}
fn close_network_editor(){
    if let Some(p)=NETWORK_EDITOR.with(|s|s.borrow_mut().take()){unsafe{DestroyWindow(p.hwnd);}}
}
fn profile_list(h:H,rows:&[String],selected:Option<usize>){
    unsafe{SendMessageW(h,0x0184,0,0);}
    for row in rows{unsafe{SendMessageW(h,0x0180,0,wide(row).as_ptr()as isize);}}
    if let Some(i)=selected.filter(|i|*i<rows.len()){unsafe{SendMessageW(h,0x0186,i,0);}}
}
fn profile_selected(h:H)->Option<usize>{let n=unsafe{SendMessageW(h,0x0188,0,0)};(n>=0).then_some(n as usize)}
fn profile_eq(a:&str,b:&str)->bool{a.to_lowercase()==b.to_lowercase()}
unsafe extern "system" fn network_editor_wndproc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    if let Some(result)=agent_theme::message(hwnd,msg,w,l,false){return result;}
    match msg{
        WM_CLOSE=>{close_network_editor();return 0;},
        WM_DESTROY=>{NETWORK_EDITOR.with(|s|{let mut p=s.borrow_mut();if p.as_ref().is_some_and(|p|p.hwnd==hwnd){p.take();}});return 0;},
        WM_COMMAND=>{
            let id=(w&0xffff)as u16;
            let close=NETWORK_EDITOR.with(|s|{
                let mut slot=s.borrow_mut();let Some(p)=slot.as_mut()else{return false;};
                if p.hwnd!=hwnd||p.saving.is_some(){return false;}
                let saved=profile_selected(p.available).and_then(|i|p.saved.get(i)).cloned();
                let internet=profile_selected(p.internet);let office=profile_selected(p.office);
                let mut select_internet=internet;let mut select_office=office;
                match id{
                    185=>{if let Some(name)=saved{if p.profiles.internet.len()<6&&!p.profiles.internet.iter().chain(p.profiles.office.iter()).any(|x|profile_eq(x,&name)){
                        p.profiles.internet.push(name);select_internet=Some(p.profiles.internet.len()-1);}}},
                    186=>{if let Some(i)=internet.filter(|i|*i<p.profiles.internet.len()){p.profiles.internet.remove(i);select_internet=Some(i.saturating_sub(1));}},
                    187=>{if let Some(i)=internet.filter(|i|*i>0&&*i<p.profiles.internet.len()){p.profiles.internet.swap(i,i-1);select_internet=Some(i-1);}},
                    188=>{if let Some(i)=internet.filter(|i|*i+1<p.profiles.internet.len()){p.profiles.internet.swap(i,i+1);select_internet=Some(i+1);}},
                    189=>{if let Some(name)=saved{if p.profiles.office.len()<6&&!p.profiles.internet.iter().chain(p.profiles.office.iter()).any(|x|profile_eq(x,&name)){
                        p.profiles.office.push(name);select_office=Some(p.profiles.office.len()-1);}}},
                    190=>{if let Some(i)=office.filter(|i|*i<p.profiles.office.len()){p.profiles.office.remove(i);select_office=Some(i.saturating_sub(1));}},
                    191=>{
                        let id=NETWORK_SAVE_ID.fetch_add(1,Ordering::Relaxed);
                        if p.tx.send(Action::NetworkSave(p.profiles.clone(),id)).is_ok(){
                            p.saving=Some(id);enabled(p.save,false);text(p.info,"Đang kiểm tra và lưu danh sách Wi-Fi...");
                        }else{text(p.info,"Chưa gửi được yêu cầu lưu. Danh sách đang chỉnh được giữ nguyên.");}
                        return false;
                    },
                    192=>return true,
                    _=>return false,
                }
                profile_list(p.internet,&p.profiles.internet,select_internet);profile_list(p.office,&p.profiles.office,select_office);false
            });
            if close{close_network_editor();}return 0;
        },
        _=>{}
    }
    DefWindowProcW(hwnd,msg,w,l)
}
fn register_network_editor(instance:H)->io::Result<()>{
    let name=wide(NETWORK_EDITOR_CLASS);
    let class=WndClass{style:3,proc:Some(network_editor_wndproc),cls_extra:0,wnd_extra:0,instance,
        icon:ptr::null_mut(),cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},background:6usize as H,
        menu:ptr::null_mut(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{return Err(io::Error::last_os_error());}Ok(())
}
fn show_network_editor(main:H,saved:Vec<String>,profiles:windows_network::Profiles,tx:Sender<Action>)->io::Result<()>{
    close_network_editor();
    let instance=unsafe{GetModuleHandleW(ptr::null())};
    let dpi=unsafe{GetDpiForWindow(main)}.max(96)as i32;let scale=|n:i32|n*dpi/96;
    let width=scale(850);let height=scale(430);
    let x=unsafe{(GetSystemMetrics(0)-width).max(0)/2};let y=unsafe{(GetSystemMetrics(1)-height).max(0)/2};
    let hwnd=unsafe{CreateWindowExW(0x80,wide(NETWORK_EDITOR_CLASS).as_ptr(),wide("Chọn Wi-Fi đã lưu · thứ tự ưu tiên").as_ptr(),
        0x00c80000,x,y,width,height,main,ptr::null_mut(),instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    let result=(||{
        let put=|h:H,x:i32,y:i32,w:i32,hg:i32|unsafe{MoveWindow(h,scale(x),scale(y),scale(w),scale(hg),1);};
        let info=child(hwnd,instance,"STATIC","Chỉ dùng Wi-Fi đã lưu trên máy. Chọn tối đa 6 mạng mỗi nhóm; thứ tự Internet từ trên xuống. Không lưu mật khẩu.",0,0,0)?;
        put(info,16,12,790,45);
        for (name,x) in [("Windows đã lưu",16),("Internet ưu tiên",318),("Mạng Office",586)]{
            let h=child(hwnd,instance,"STATIC",name,0,0,0)?;put(h,x,60,230,22);
        }
        let list=|x|->io::Result<H>{let h=child(hwnd,instance,"LISTBOX","",0,WS_TABSTOP|0x00200000|0x0100|1,0x200)?;put(h,x,87,230,220);Ok(h)};
        let available=list(16)?;let internet=list(318)?;let office=list(586)?;
        profile_list(available,&saved,None);profile_list(internet,&profiles.internet,None);profile_list(office,&profiles.office,None);
        let mut save=ptr::null_mut();
        for (id,label,x,y,w) in [(185,"Thêm →",250,89,64),(186,"← Xóa",250,126,64),(187,"↑",250,163,64),(188,"↓",250,200,64),
            (189,"Thêm Office",586,310,112),(190,"Xóa Office",704,310,112),(191,"Lưu",586,350,112),(192,"Hủy",704,350,112)]{
            let h=child(hwnd,instance,"BUTTON",label,id,WS_TABSTOP,0)?;put(h,x,y,w,30);if id==191{save=h;}
        }
        Ok::<_,io::Error>(NetworkEditor{hwnd,available,internet,office,info,save,saved,profiles,tx,saving:None})
    })();
    match result{Ok(p)=>{NETWORK_EDITOR.with(|s|*s.borrow_mut()=Some(p));agent_theme::apply_window(hwnd);unsafe{ShowWindow(hwnd,5);UpdateWindow(hwnd);}Ok(())},
        Err(e)=>{unsafe{DestroyWindow(hwnd);}Err(e)}}
}
#[repr(C)]
struct CommonControls{size:u32,classes:u32}
#[link(name="comctl32")]
extern "system"{fn InitCommonControlsEx(info:*const CommonControls)->i32;}
#[repr(C)]
struct ListColumn{mask:u32,fmt:i32,cx:i32,text:*mut u16,max:i32,subitem:i32,image:i32,order:i32,min_width:i32,default_width:i32,ideal_width:i32}
#[repr(C)]
struct ListItem{mask:u32,item:i32,subitem:i32,state:u32,state_mask:u32,text:*mut u16,max:i32,image:i32,param:isize,indent:i32,group_id:i32,columns:u32,column_ptr:*mut u32,column_fmt:*mut i32,group:i32}
#[repr(C)]
struct LockNotifyHeader{source:H,id:usize,code:i32}
#[repr(C)]
struct ItemActivate{header:LockNotifyHeader,item:i32,subitem:i32,new_state:u32,old_state:u32,changed:u32,point:Point,param:isize,key_flags:u32}
const HISTORY_COLUMNS:[(&str,i32);11]=[("Thời gian",86),("MNV / User",120),("Họ tên",180),("Nhà thầu",140),("Cụm gửi",100),("Kết quả",210),("PickList đầy đủ",170),("Nhập sai",78),("Khóa",120),("Xử lý",82),("User Agent xử lý",145)];
fn create_report_grid(parent:H,instance:H,columns:&[(&str,i32)])->io::Result<H>{
    create_report_grid_mode(parent,instance,columns,false)
}
fn create_report_grid_mode(parent:H,instance:H,columns:&[(&str,i32)],multi:bool)->io::Result<H>{
    create_report_grid_id(parent,instance,columns,multi,0)
}
fn create_report_grid_id(parent:H,instance:H,columns:&[(&str,i32)],multi:bool,id:u16)->io::Result<H>{
    let info=CommonControls{size:std::mem::size_of::<CommonControls>() as u32,classes:1};
    if unsafe{InitCommonControlsEx(&info)}==0{return Err(io::Error::last_os_error());}
    let style=WS_TABSTOP|1|(if multi{0}else{4})|0x0008|(if id==ID_MANUAL_ROWS{0x2000|0x8000}else{0});
    let h=child(parent,instance,"SysListView32","",id,style,0x200)?;
    let dpi=unsafe{GetDpiForWindow(parent)}.max(96) as i32;
    unsafe{SendMessageW(h,0x1036,0,0x00010021);}
    for (i,(title,width)) in columns.iter().enumerate(){
        let mut title=wide(title);
        let mut col:ListColumn=unsafe{std::mem::zeroed()};
        col.mask=0x000e;col.cx=width*dpi/96;col.text=title.as_mut_ptr();col.subitem=i as i32;
        if unsafe{SendMessageW(h,0x1061,i,&col as *const _ as isize)}<0{return Err(io::Error::other("history column insert"));}
    }
    Ok(h)
}
fn render_report<const N:usize>(grid:H,rows:&[[String;N]])->bool{
    unsafe{SendMessageW(grid,0x000b,0,0);SendMessageW(grid,0x1009,0,0);}
    let mut complete=true;
    'rows:for (i,row) in rows.iter().enumerate(){
        for (j,value) in row.iter().enumerate(){
            let mut value=wide(value);
            let mut item:ListItem=unsafe{std::mem::zeroed()};
            item.mask=1;item.item=i as i32;item.subitem=j as i32;item.text=value.as_mut_ptr();
            let result=unsafe{if j==0{SendMessageW(grid,0x104d,0,&item as *const _ as isize)}
                else{SendMessageW(grid,0x1074,i,&item as *const _ as isize)}};
            if (j==0&&result!=i as isize)||(j>0&&result==0){complete=false;break 'rows;}
        }
    }
    unsafe{SendMessageW(grid,0x000b,1,0);UpdateWindow(grid);}
    complete
}
fn update_report_cells<const N:usize>(grid:H,old:&[[String;N]],new:&[[String;N]])->bool{
    if old.len()!=new.len()||unsafe{SendMessageW(grid,0x1004,0,0)}!=old.len()as isize{return false;}
    if old==new{return true;}
    unsafe{SendMessageW(grid,0x000b,0,0);}
    let complete=(||{
        for (i,(a,b)) in old.iter().zip(new).enumerate(){
            for (col,value) in b.iter().enumerate(){if &a[col]==value{continue;}
                let mut value=wide(value);let mut item:ListItem=unsafe{std::mem::zeroed()};
                item.mask=1;item.item=i as i32;item.subitem=col as i32;item.text=value.as_mut_ptr();
                if unsafe{SendMessageW(grid,0x1074,i,&item as *const _ as isize)}==0{return false;}
            }
        }true
    })();
    unsafe{SendMessageW(grid,0x000b,1,0);InvalidateRect(grid,ptr::null(),0);}
    complete
}
fn report_widths<const N:usize>(mins:[i32;N],weights:[i32;N],available:i32)->[i32;N]{
    let base=mins.iter().sum::<i32>();let total=weights.iter().sum::<i32>();
    if available<=base||total<=0{return mins;}
    let free=available-base;let mut used=0;
    std::array::from_fn(|i|{
        let extra=if i+1==N{free-used}else{free*weights[i]/total};
        used+=extra;mins[i]+extra
    })
}
fn fit_report_columns<const N:usize>(grid:H,mins:[i32;N],weights:[i32;N]){
    let dpi=unsafe{GetDpiForWindow(grid)}.max(96)as i32;
    let mut r=Rect::default();if unsafe{GetClientRect(grid,&mut r)}==0{return;}
    let available=(r.right-r.left-unsafe{GetSystemMetrics(2)}-4).max(1);
    let widths=report_widths(mins.map(|w|w*dpi/96),weights,available);
    for (i,w) in widths.into_iter().enumerate(){unsafe{if SendMessageW(grid,0x101d,i,0)!=w as isize{SendMessageW(grid,0x101e,i,w as isize);}}}
}
// E212 source column budgets. No resize on individual cell content refresh.
fn roster_widths(available:i32,dpi:u32)->[i32;11]{
    let scale=|n:i32|((n as i64*dpi as i64+48)/96) as i32;
    let mins=[65,100,90,63,105,85,130,130,75,100,65].map(|n|scale(n).max(20));
    let maxs=[210,255,330,170,275,140,590,385,105,140,95].map(scale);
    let weights=[1,2,3,1,2,1,5,3,1,1,1];
    let sum=mins.iter().sum::<i32>();
    if sum>available{
        let mut used=0;
        return std::array::from_fn(|i|{let w=if i==10{(available-used).max(20)}else{((mins[i] as i64*available.max(1) as i64/sum as i64)as i32).max(20)};used+=w;w});
    }
    let mut widths=mins;let mut room=available-sum;
    for _ in 0..6{
        if room<=0{break;}
        let need=(0..11).map(|i|(maxs[i]-widths[i]).max(0)*weights[i]).sum::<i32>();
        if need<=0{break;}
        let budget=room;let mut moved=0;
        for i in 0..11{
            let gap=(maxs[i]-widths[i]).max(0);if gap==0||room<=0{continue;}
            let grant=((budget as i64*gap as i64*weights[i] as i64/need as i64)as i32).max(1).min(gap).min(room);
            widths[i]+=grant;room-=grant;moved+=grant;
        }
        if moved==0{break;}
    }
    for pass in 0..4{for i in [6,2,7,1,4]{
        if room<=0{break;}
        let grant=(maxs[i]-widths[i]).max(0).min((room/(5-pass)).max(1)).min(room);
        widths[i]+=grant;room-=grant;
    }}
    widths
}
fn fit_roster_columns(grid:H){
    let dpi=unsafe{GetDpiForWindow(grid)}.max(96);
    let mut r=Rect::default();if unsafe{GetClientRect(grid,&mut r)}==0{return;}
    let available=(r.right-r.left-unsafe{GetSystemMetrics(2)}-5).max(1);
    for (i,w) in roster_widths(available,dpi).into_iter().enumerate(){unsafe{if SendMessageW(grid,0x101d,i,0)!=w as isize{SendMessageW(grid,0x101e,i,w as isize);}}}
}
fn roster_action_cells(row:&supra_agent_core::picker_admin::Row,own:&[supra_agent_core::picker_admin::CallRef],privileged:bool,now:i64)->[String;11]{
    let cells=supra_agent_core::roster_view::grid_cells(row);
    let picker=row.1.as_ref().filter(|t|t.valid());
    let remote=row.2.as_ref().is_some_and(|t|t.valid()&&(matches!(t,supra_agent_core::remote_control::Target::Web{..})||privileged));
    std::array::from_fn(|i|match i{
        0..=7=>cells[i].clone(),
        8 if picker.is_some()||remote=>"Kích User".into(),
        9 if picker.is_some()=>"Liên hệ picker".into(),
        10 if picker.is_some_and(|t|own.iter().any(|c|c.user==t.user&&c.until>now))=>"Kết thúc".into(),
        _=>String::new()
    })
}
// v195 D160 measured visible text; no background sizing work.
const HISTORY_MIN:[i32;11]=[74,95,125,90,78,115,125,66,70,66,110];
fn history_widths(floor:[i32;11],preferred:[i32;11],available:i32,cap:i32)->[i32;11]{
    let pref:[i32;11]=std::array::from_fn(|i|preferred[i].max(floor[i]).min(cap.max(floor[i])));
    let floor_total=floor.iter().sum::<i32>();let pref_total=pref.iter().sum::<i32>();
    if floor_total>=available{return floor;}
    if pref_total>available{
        let shrink=pref_total-available;let capacity=(pref_total-floor_total).max(1);
        return std::array::from_fn(|i|floor[i].max(pref[i]-((shrink as f64)*(pref[i]-floor[i])as f64/capacity as f64).round_ties_even()as i32));
    }
    let mut width=pref;let mut spare=available-pref_total;
    for i in [2,5,6,10]{let extra=(cap-width[i]).min(spare/4).max(0);width[i]+=extra;spare-=extra;}
    width
}
fn history_fit_columns(grid:H,view:&HistoryView){
    let dpi=unsafe{GetDpiForWindow(grid)}.max(96)as i32;let scale=|v:i32|v*dpi/96;
    let mut r=Rect::default();if unsafe{GetClientRect(grid,&mut r)}==0||r.right-r.left<scale(220){return;}
    let top=unsafe{SendMessageW(grid,0x1027,0,0)}.max(0)as usize;
    let visible=unsafe{SendMessageW(grid,0x1028,0,0)}.max(1)as usize;
    let measure=|s:&str|{let s=wide(s);(unsafe{SendMessageW(grid,0x1057,0,s.as_ptr()as isize)}.max(0)as i32).saturating_add(scale(10))};
    let mut pref=HISTORY_COLUMNS.map(|(title,_)|measure(title));
    for row in view.rows.iter().skip(top).take(visible.min(128)){for (i,value) in row.iter().enumerate(){pref[i]=pref[i].max(measure(value));}}
    let available=(r.right-r.left-unsafe{GetSystemMetrics(2)}-scale(4)).max(scale(220));
    let widths=history_widths(HISTORY_MIN.map(scale),pref,available,scale(460));
    for (i,width) in widths.into_iter().enumerate(){unsafe{if SendMessageW(grid,0x101d,i,0)!=width as isize{SendMessageW(grid,0x101e,i,width as isize);}}}
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
enum HistoryEdit{Delete(usize),Insert(usize),Update{old:usize,new:usize}}
fn history_edits(old:&HistoryView,new:&HistoryView)->Option<Vec<HistoryEdit>>{
    if old.day!=new.day||old.keys.len()!=old.rows.len()||new.keys.len()!=new.rows.len(){return None;}
    let positions:std::collections::HashMap<&str,usize>=old.keys.iter().enumerate().map(|(i,k)|(k.as_str(),i)).collect();
    let keep:std::collections::HashSet<&str>=new.keys.iter().map(String::as_str).collect();
    if positions.len()!=old.keys.len()||keep.len()!=new.keys.len()||positions.contains_key("")||keep.contains(""){return None;}
    // A timestamp correction may reorder surviving keys: rebuild canonically.
    let mut last=None;
    for key in &new.keys{if let Some(&i)=positions.get(key.as_str()){if last.is_some_and(|prev|i<=prev){return None;}last=Some(i);}}
    let mut edits=Vec::new();
    for (i,key) in old.keys.iter().enumerate().rev(){if !keep.contains(key.as_str()){edits.push(HistoryEdit::Delete(i));}}
    for (i,key) in new.keys.iter().enumerate(){
        if let Some(&prior)=positions.get(key.as_str()){if old.rows[prior]!=new.rows[i]{edits.push(HistoryEdit::Update{old:prior,new:i});}}
        else{edits.push(HistoryEdit::Insert(i));}
    }
    Some(edits)
}
fn apply_history_edits(grid:H,old:&HistoryView,new:&HistoryView,edits:&[HistoryEdit])->bool{
    if unsafe{SendMessageW(grid,0x1004,0,0)}!=old.rows.len()as isize{return false;}
    if edits.is_empty(){return true;}
    unsafe{SendMessageW(grid,0x000b,0,0);}
    let complete=(||{
        for edit in edits{
            let (prior,index)=match *edit{
                HistoryEdit::Delete(i)=>{if unsafe{SendMessageW(grid,0x1008,i,0)}==0{return false;}continue;},
                HistoryEdit::Insert(i)=>(None,i),HistoryEdit::Update{old,new}=>(Some(old),new),
            };
            for (col,value) in new.rows[index].iter().enumerate(){
                if prior.is_some_and(|i|&old.rows[i][col]==value){continue;}
                let mut value=wide(value);let mut item:ListItem=unsafe{std::mem::zeroed()};
                item.mask=1;item.item=index as i32;item.subitem=col as i32;item.text=value.as_mut_ptr();
                let insert=prior.is_none()&&col==0;
                let result=unsafe{if insert{SendMessageW(grid,0x104d,0,&item as *const _ as isize)}else{SendMessageW(grid,0x1074,index,&item as *const _ as isize)}};
                if if insert{result!=index as isize}else{result==0}{return false;}
            }
        }
        (unsafe{SendMessageW(grid,0x1004,0,0)})==new.rows.len()as isize
    })();
    unsafe{SendMessageW(grid,0x000b,1,0);InvalidateRect(grid,ptr::null(),0);}
    complete
}
fn history_status(grid:H,status:H,view:&HistoryView,complete:bool)->bool{
    if complete{history_fit_columns(grid,view);text(status,&format!("Ngày vận hành {} · {} request · reset lúc 05:00 · tự đồng bộ giữa các Agent.",view.day,view.rows.len()));}
    else{text(status,"Lịch sử tạm lỗi hiển thị. Dữ liệu gốc được giữ nguyên.");}
    complete
}
fn render_history(grid:H,status:H,view:&HistoryView)->bool{history_status(grid,status,view,render_report(grid,&view.rows))}
fn restore_report_top(grid:H,index:usize){
    let first=unsafe{SendMessageW(grid,0x1027,0,0)};
    let mut r=Rect::default();
    if first<0||unsafe{SendMessageW(grid,0x100e,first as usize,&mut r as *mut _ as isize)}==0{return;}
    let row=(r.bottom-r.top).max(1);
    let delta=(index as i64-first as i64).saturating_mul(i64::from(row)).clamp(i64::from(i32::MIN),i64::from(i32::MAX));
    if delta!=0{unsafe{SendMessageW(grid,0x1014,0,delta as isize);}}
}
fn same_roster_identity(old:&supra_agent_core::picker_admin::Row,r:&supra_agent_core::picker_admin::Row)->bool{
    match (&old.1,&old.2){
        (Some(p),_)=>r.1.as_ref().is_some_and(|v|v.same(p)),
        (_,Some(t))=>r.2.as_ref()==Some(t),
        _=>r.1.is_none()&&r.2.is_none()&&match (&old.3,&r.3){
            (Some(a),Some(b))=>a.kind==b.kind&&a.cells[..4]==b.cells[..4],
            (None,None)=>r.0==old.0,_=>false,
        },
    }
}
fn roster_visible(row:&supra_agent_core::picker_admin::Row,filter:supra_agent_core::roster_view::Filter,query:&str)->bool{
    use supra_agent_core::roster_view::{self,Filter};
    let Some(d)=row.3.as_ref()else{return roster_view::visible(&row.0,filter,query);};
    if filter!=Filter::All&&filter!=d.kind{return false;}
    let q=query.trim().to_lowercase();if q.is_empty(){return true;}
    let has=|i:usize|d.cells[i].to_lowercase().contains(&q);
    match d.kind{
        Filter::Picker=>has(0)||has(1)||has(2),
        Filter::Web|Filter::Reporter=>has(1)||has(2)||has(3),
        Filter::Agent=>has(1)||has(2)||"agent".contains(&q),
        Filter::All=>false,
    }
}
fn roster_anchor(old:&supra_agent_core::picker_admin::Row,rows:&[supra_agent_core::picker_admin::Row])->Option<usize>{
    let mut matches=rows.iter().enumerate().filter(|(_,r)|same_roster_identity(old,r));
    let (index,_)=matches.next()?;if matches.next().is_some(){None}else{Some(index)}
}
fn history_anchor(old:&HistoryView,new:&HistoryView,index:usize)->Option<usize>{
    if old.day!=new.day{return None;}
    let key=old.keys.get(index)?;new.keys.iter().position(|k|k==key)
}
fn update_history(grid:H,status:H,old:&HistoryView,new:&HistoryView)->bool{
    let selected=usize::try_from(unsafe{SendMessageW(grid,0x100c,usize::MAX,2)}).ok().and_then(|i|history_anchor(old,new,i));
    let top=usize::try_from(unsafe{SendMessageW(grid,0x1027,0,0)}).ok().and_then(|i|history_anchor(old,new,i));
    let complete=if let Some(edits)=history_edits(old,new){
        if apply_history_edits(grid,old,new,&edits){history_status(grid,status,new,true)}else{render_history(grid,status,new)}
    }else{render_history(grid,status,new)};
    if complete{
        // Restore only the same request, never the row that happens to occupy
        // the old numeric index after an insertion or reorder.
        let mut state:ListItem=unsafe{std::mem::zeroed()};state.state_mask=3;
        unsafe{SendMessageW(grid,0x102b,usize::MAX,&state as *const _ as isize);}
        if let Some(i)=selected{state.state=3;unsafe{SendMessageW(grid,0x102b,i,&state as *const _ as isize);}}
        if let Some(i)=top{restore_report_top(grid,i);history_fit_columns(grid,new);}
    }
    complete
}
fn nav_window(available:i32,count:usize,offset:usize)->(usize,usize,bool){
    let normal=(available.max(0)/55).max(1)as usize;
    let overflow=count>normal;
    let capacity=if overflow{((available-36).max(0)/55).max(1)as usize}else{normal};
    (offset.min(count.saturating_sub(capacity)),capacity,overflow)
}
impl Controls{
    fn create(hwnd:H,instance:H)->io::Result<Self>{
        let label=|s:&str|child(hwnd,instance,"STATIC",s,0,0,0);
        let button=|s:&str,id:u16|child(hwnd,instance,"BUTTON",s,id,WS_TABSTOP,0);
        let edit=|id:u16,style:u32|child(hwnd,instance,"EDIT","",id,WS_TABSTOP|0x80|style,0x200);
        let mut roster_notices=[ptr::null_mut();ROSTER_NOTICE_COUNT];
        for (i,h) in roster_notices.iter_mut().enumerate(){
            *h=child(hwnd,instance,"STATIC","",ROSTER_NOTICE_FIRST+i as u16,0x4000,0)?;
            unsafe{ShowWindow(*h,0);}
        }
        let bars=CommonControls{size:std::mem::size_of::<CommonControls>() as u32,classes:4};
        if unsafe{InitCommonControlsEx(&bars)}==0{return Err(io::Error::last_os_error());}
        let roster_toolbar=child(hwnd,instance,ROSTER_TOOLBAR_CLASS,"",0,0x02000000|0x00100000,0x00010000)?;
        let roster_button=|s:&str,id:u16|child(roster_toolbar,instance,"BUTTON",s,id,WS_TABSTOP,0);
        let c=Self{
            title:label("Phát triển hệ thống · tamnv2 | Pick Pack 1291")?,
            sidebar_version:label(concat!("Agent v",env!("CARGO_PKG_VERSION")))?,
            quick_title:label("TIỆN ÍCH NHANH")?,quick_network:button("Chọn mạng",ID_QUICK_NETWORK)?,quick_log:button("Log",ID_QUICK_LOG)?,
            compact_agent:button("Agent",ID_COMPACT_AGENT)?,compact_pick:button("PickList",ID_COMPACT_PICK)?,compact_resources:button("Tài nguyên",ID_COMPACT_RESOURCES)?,compact_page:Cell::new(0),agent_panel:Cell::new(false),manual_on_overview:Cell::new(false),desktop_panel:Cell::new(false),
            web_tools:button("Công cụ Web",ID_WEB_TOOLS)?,web_title:label("Web Confirm · Agent")?,web_empty:label("Web Confirm chưa sẵn sàng. Mở Web Agent để sử dụng.")?,
            heading:label("Hệ thống Agent | Chưa đăng nhập")?,
            user_label:label("Tài khoản quản trị Agent")?,user:edit(ID_USER,0)?,
            password_label:label("Mật khẩu / mã xác thực")?,password:edit(ID_PASSWORD,0x20)?,
            login:button("Đăng nhập",ID_LOGIN)?,code:button("Gửi mã xác thực",ID_CODE)?,
            logout:button("Đăng xuất",ID_LOGOUT)?,exit:button("Tắt Agent",ID_EXIT)?,exit_menu:button("Thoát Agent",ID_EXIT_MENU)?,handoff_nav:button("Chuyển Agent chính",ID_HANDOFF_NAV)?,background:button("Xuống nền",ID_BACKGROUND)?,
            nav_up:button("Lên",ID_NAV_UP)?,nav_down:button("Xuống",ID_NAV_DOWN)?,
            status:label("Chưa đăng nhập Agent.")?,
            runtime:label(if RELEASE_PARITY_READY{"Relay: chưa xác minh phiên và vai trò Agent."}else{"Bản tích hợp nội bộ: HA, Confirm tự động và SKU chưa kích hoạt. Không dùng vận hành."})?,
            overview_tab:button("Tổng quan vận hành",ID_OVERVIEW)?,web_tab:button("Trình duyệt xác nhận PickList",ID_WEB_TAB)?,
            web_open:button("Mở Web Agent",ID_WEB_OPEN)?,web_check:button("Kiểm tra Web",ID_WEB_CHECK)?,
            web_protect:button("Mở khóa Web",ID_WEB_PROTECT)?,web_stop:button("Tắt Web Agent",ID_WEB_STOP)?,web_reset:button("Xóa phiên Web",ID_WEB_RESET)?,web_monitor:button("Giám sát Web: TẮT",ID_WEB_MONITOR)?,
            storage_open:button("Mở thư mục dữ liệu",ID_STORAGE_OPEN)?,storage_move:button("Đổi nơi lưu trữ",ID_STORAGE_MOVE)?,
            storage_refresh:button("Làm mới dung lượng",ID_STORAGE_MEASURE)?,storage_size:label("Dung lượng Web Agent: chưa đọc")?,
            repair_button:button("Tải Web Agent",ID_WEB_REPAIR)?,
            viewport:child(hwnd,instance,"STATIC","",0,0x02000000|0x04000000,0)?,
            manual_tab:button("PickList",ID_MANUAL_TAB)?,
            manual_label:label("Xử lý PickList | Chưa sẵn sàng")?,manual_status:label("")?,manual_bulk:Cell::new(false),
            manual_query:edit(ID_MANUAL_QUERY,0)?,
            manual_search:button("Tìm kiếm",ID_MANUAL_SEARCH)?,
            manual_rows:create_report_grid_id(hwnd,instance,&[("PickList",310),("Thao tác",118),("Trạng thái",130)],false,ID_MANUAL_ROWS)?,
            manual_confirm:button("Xác nhận dòng chọn",ID_MANUAL_CONFIRM)?,
            manual_all:button("Xác nhận tất cả",ID_MANUAL_ALL)?,
            manual_prev:button("Trước",ID_MANUAL_PREV)?,manual_next:button("Tiếp",ID_MANUAL_NEXT)?,manual_page_text:label("")?,
            sku_tab:button("Đồng bộ danh mục SKU",ID_SKU_TAB)?,sku_refresh:button("Kiểm tra trạng thái",ID_SKU_REFRESH)?,
            sku_run:button("Cập nhật ngay",ID_SKU_RUN)?,
            sku_rows:create_report_grid(hwnd,instance,&[("Lượt cập nhật",120),("Lịch",130),("Trạng thái",130),("Hoàn thành",130),("Người thực hiện",150),("Biên nhận",280)])?,
            sku_manual_grid:create_report_grid(hwnd,instance,&[("Lịch",130),("Trạng thái",130),("Hoàn thành",130),("Người thực hiện",150),("Biên nhận",280)])?,sku_manual_label:label("5 lượt cập nhật thủ công gần nhất")?,
            sku_context:label("Chưa xác minh vai trò Agent và Web Agent.")?,sku_progress:label("")?,sku_summary:label("Chưa có trạng thái SKU.")?,
            network:label("Mạng: Chưa xác định")?,network_refresh:button("Kiểm tra mạng",ID_NETWORK_REFRESH)?,
            network_config:button("Chọn mạng / Ưu tiên",ID_NETWORK_CONFIG)?,network_test:button("Thử kết nối Worker",ID_NETWORK_TEST)?,
            pda_tab:button("Danh sách phiên",ID_PDA_TAB)?,pda_refresh:roster_button("Làm mới danh sách",ID_ROSTER_REFRESH)?,pda_kick:button("Kích User",ID_PICKER_KICK)?,pda_close:roster_button("Dừng gọi",ID_CALL_CLOSE)?,pda_call:button("Gọi về bàn CV",ID_PICKER_CALL)?,pda_chat:button("Gửi chat",ID_PICKER_CHAT)?,pda_message:edit(ID_PICKER_MESSAGE,0)?,pda_resolve:button("Kết thúc cuộc gọi chọn",ID_CALL_RESOLVE)?,pda_bulk:roster_button("Kích tất cả",ID_BULK_PREVIEW)?,pda_bulk_proof:edit(ID_BULK_PROOF,0x20)?,pda_remote:button("Kích Web / Agent",ID_REMOTE_ISSUE)?,pda_rows:create_report_grid_id(hwnd,instance,&[("Nhà thầu",106),("Mã nhân viên / User",155),("Họ và tên",185),("Vị trí",100),("Phiên bản / Kênh",176),("Đăng nhập",126),("Hoạt động gần nhất",164),("Trạng thái",235),("Kích User",96),("Chuyên viên",118),("Kết thúc",82)],true,ID_ROSTER_GRID)?,roster_toolbar,roster_offset:Cell::new(0),roster_filters:[roster_button("Tất cả (—)",240)?,roster_button("Agent (—)",241)?,roster_button("Web (—/—)",242)?,roster_button("Picker (—)",243)?,roster_button("Reporter (—)",244)?],roster_filter:Cell::new(0),roster_group:roster_button("Liên hệ",ID_ROSTER_GROUP)?,roster_privileged:Cell::new(false),roster_search:child(roster_toolbar,instance,"EDIT","",ID_ROSTER_SEARCH,WS_TABSTOP|0x80,0x200)?,roster_summary:label("Danh sách phiên chưa xác minh")?,overview_fleet:create_report_grid(hwnd,instance,&[("User",90),("Máy",120),("Vai trò",100),("Web",105),("Build",55),("Lần cuối",75)])?,
            roster_notices,
            shift_tab:button("Ca vận hành",ID_SHIFT_TAB)?,shift_status:label("Chưa xác minh lịch vận hành.")?,
            shift_yes:button("Có tăng ca",ID_SHIFT_YES)?,shift_no:button("Không tăng ca",ID_SHIFT_NO)?,
            shift_extend:button("Gia hạn +1 giờ",ID_SHIFT_EXTEND)?,shift_cancel:button("Kết thúc tăng ca",ID_SHIFT_CANCEL)?,
            shift_early:button("Bật sớm trước 05:45",ID_SHIFT_EARLY)?,
            handoff_label:label("Chuyển Agent chính")?,handoff_rows:child(hwnd,instance,"LISTBOX","",ID_HANDOFF_ROWS,WS_TABSTOP|0x00200000|0x00100000,0x200)?,
            handoff_refresh:button("Kiểm tra Agent",ID_HANDOFF_REFRESH)?,handoff_send:button("Chuyển PRIMARY",ID_HANDOFF_SEND)?,
            history_tab:button("Lịch sử xác nhận PickList",ID_HISTORY_TAB)?,history_status:label("Lịch sử xác nhận PickList")?,history_grid:create_report_grid(hwnd,instance,&HISTORY_COLUMNS)?,
            log_status:label("Logs · nhật ký đã khử thông tin nhạy cảm.")?,log_open:button("Mở file Logs",ID_LOG_OPEN)?,log_send:button("Gửi Logs",ID_LOG_SEND)?,log_support:button("Yêu cầu log hệ thống",ID_SUPPORT_LOG)?,
            lock_tab:button("Mở khóa Picker",ID_LOCK_TAB)?,lock_status:label("Picker bị khóa")?,lock_grid:create_report_grid(hwnd,instance,&[("Picker",240),("Mức khóa",120),("Mở khóa lúc",180),("Còn lại",150)])?,lock_unlock:button("Mở khóa Picker",ID_LOCK_UNLOCK)?,
            performance_tab:button("Hiệu năng",ID_PERFORMANCE_TAB)?,
            desktop_title:label("TÀI NGUYÊN DESKTOP")?,
            desktop_interval:child(hwnd,instance,"COMBOBOX","",ID_DESKTOP_INTERVAL,WS_TABSTOP|3|0x00200000,0)?,
            desktop_values:label("Máy: CPU -- · RAM --\r\nỔ đĩa -- · GPU --\r\nMạng --\r\nAgent: CPU -- · RAM --")?,
            desktop_chart:desktop_chart::create(hwnd,instance)?,
            usage_tab:button("Giám sát mức sử dụng dịch vụ",ID_USAGE_TAB)?,
            usage_range:child(hwnd,instance,"COMBOBOX","",ID_USAGE_RANGE,WS_TABSTOP|3|0x00200000,0)?,
            usage_export_mode:child(hwnd,instance,"COMBOBOX","",ID_USAGE_EXPORT_MODE,WS_TABSTOP|3|0x00200000,0)?,usage_export:button("Tải số liệu Usage (ZIP)",ID_USAGE_EXPORT)?,
            usage_refresh:button("Cập nhật ngay",ID_USAGE_REFRESH)?,update_button:button("Cập nhật",ID_UPDATE)?,autostart:child(hwnd,instance,"BUTTON","Tự khởi động Windows",ID_AUTOSTART,WS_TABSTOP|3,0)?,
            theme_label:label("Giao diện")?,theme_track:child(hwnd,instance,"msctls_trackbar32","",ID_THEME_TRACK,0x10,0)?,
            theme_caption:child(hwnd,instance,"STATIC","SÁNG        AUTO        TỐI",0,1,0)?,theme_icons:child(hwnd,instance,"STATIC","",ID_THEME_ICONS,0x0d,0)?,
            usage_status:label("Chưa có số liệu Usage.")?,usage_local:label("")?,
            usage_cards:agent_usage_cards::create(hwnd,instance)?,usage_details:button("Bảng số liệu",ID_USAGE_DETAILS)?,
            usage_grid:create_report_grid(hwnd,instance,&[("Chỉ số",240),("Nguồn",120),("Phạm vi",165),("Giá trị",130),("Trạng thái",125),("Mẫu mới nhất",175),("Hôm nay",130),("Target ngày",170),("% target",100),("Dự báo",220),("Đã dùng kỳ",150),("Target kỳ",150),("% kỳ",140)])?,
        };
        unsafe{SendMessageW(c.theme_track,0x406,1,2<<16);SendMessageW(c.theme_track,0x415,0,1);SendMessageW(c.theme_track,0x417,0,1);SendMessageW(c.theme_track,0x405,1,agent_theme::choice().index() as isize);}
        for interval in ["1 giây","2 giây","5 giây","10 giây"]{unsafe{SendMessageW(c.desktop_interval,0x0143,0,wide(interval).as_ptr() as isize);}}
        unsafe{SendMessageW(c.desktop_interval,0x014e,0,0);}
        for range in UsageWindow::ALL{unsafe{SendMessageW(c.usage_range,0x0143,0,wide(range.name()).as_ptr() as isize);}}
        unsafe{SendMessageW(c.usage_range,0x014e,0,0);}
        unsafe{SendMessageW(c.roster_search,EM_SETLIMITTEXT,160,0);SendMessageW(c.roster_search,0x1501,1,wide("Tìm MNV / họ tên / nhà thầu").as_ptr() as isize);}
        for mode in supra_agent_core::usage_export::Mode::ALL{unsafe{SendMessageW(c.usage_export_mode,0x0143,0,wide(mode.label()).as_ptr() as isize);}}
        unsafe{SendMessageW(c.usage_export_mode,0x014e,0,0);}
        unsafe{SendMessageW(c.user,EM_SETLIMITTEXT,128,0);SendMessageW(c.password,EM_SETLIMITTEXT,1024,0);SendMessageW(c.manual_query,EM_SETLIMITTEXT,240,0);SendMessageW(c.pda_message,EM_SETLIMITTEXT,200,0);SendMessageW(c.pda_bulk_proof,EM_SETLIMITTEXT,1024,0);SendMessageW(c.pda_message,0x1501,1,wide("Nội dung chat").as_ptr() as isize);SendMessageW(c.pda_bulk_proof,0x1501,1,wide("Mật khẩu / mã xác thực").as_ptr() as isize);}
        Ok(c)
    }
    fn nav_buttons(&self,authenticated:bool,has_locks:bool,has_usage:bool)->Vec<H>{
        let mut rows=vec![self.overview_tab];
        if authenticated{rows.extend([self.web_tab,self.manual_tab,self.sku_tab,self.pda_tab,self.shift_tab,self.history_tab]);}
        rows.push(self.performance_tab);
        if authenticated&&has_locks{rows.push(self.lock_tab);}
        if authenticated&&has_usage{rows.push(self.usage_tab);}
        rows
    }
    fn layout(&self,hwnd:H,web:bool,manual:bool,sku:bool,pda:bool,shift:bool,history:bool,locks:bool,has_locks:bool,usage:bool,has_usage:bool,performance:bool,authenticated:bool,nav_offset:usize,monitor:bool){
        let dpi=unsafe{GetDpiForWindow(hwnd)}.max(96);
        let scale=|n:i32|n*dpi as i32/96;
        let mut r=Rect::default();unsafe{GetClientRect(hwnd,&mut r);}
        let width=r.right-r.left;
        let sidebar=agent_theme::sidebar_width(width,dpi);
        let left=sidebar+scale(34);let inner=(width-left-scale(18)).max(scale(280));
        let at=|h:H,x:i32,y:i32,w:i32,hh:i32|{
            unsafe{MoveWindow(h,x,scale(y),w,scale(hh),1);}
        };
        let field=inner.min(scale(440));let gap=scale(10);let half=(field-gap)/2;
        let logical_h=r.bottom*96/dpi as i32;
        at(self.title,(width-scale(370)).max(sidebar),logical_h-24,scale(358).min((width-sidebar).max(1)),24);
        let nav_x=scale(10);let nav_w=(sidebar-scale(34)).max(scale(95));let mut y=12;
        // E038 uses full-height 50+5 logical rows. Keep the global footer
        // fixed, scroll the authorized rows only if they cannot all fit.
        let footer=(logical_h-24-271).max(48);
        let rows=self.nav_buttons(authenticated,has_locks,has_usage);
        let (offset,capacity,overflow)=nav_window(footer-12,rows.len(),nav_offset);
        let visible=&rows[offset..(offset+capacity).min(rows.len())];
        for h in [self.overview_tab,self.web_tab,self.manual_tab,self.sku_tab,self.pda_tab,self.shift_tab,self.history_tab,self.performance_tab,self.lock_tab,self.usage_tab]{
            if !visible.contains(&h){unsafe{ShowWindow(h,0);}}
        }
        for h in visible{
            at(*h,nav_x,y,nav_w,50);y+=55;unsafe{ShowWindow(*h,5);}
        }
        let nav_half=(nav_w-scale(4))/2;
        for h in [self.nav_up,self.nav_down]{unsafe{ShowWindow(h,if overflow{5}else{0});}}
        if overflow{
            at(self.nav_up,nav_x,footer-34,nav_half,28);at(self.nav_down,nav_x+nav_half+scale(4),footer-34,nav_w-nav_half-scale(4),28);
            enabled(self.nav_up,offset>0);enabled(self.nav_down,offset+capacity<rows.len());
        }
        // Permanent footer: one global theme choice, never per-tab.
        // D173E036 fixed footer; reuse existing guarded actions.
        at(self.quick_title,nav_x,footer+5,nav_w,25);
        at(self.autostart,nav_x,footer+33,nav_w,33);
        at(self.quick_network,nav_x,footer+72,nav_w,33);
        at(self.quick_log,nav_x,footer+111,nav_w,33);
        at(self.theme_label,nav_x,footer+153,nav_w,20);
        at(self.theme_track,nav_x,footer+173,nav_w,31);
        at(self.theme_icons,nav_x,footer+205,nav_w,19);
        at(self.theme_caption,nav_x,footer+224,nav_w,18);
        at(self.sidebar_version,nav_x,footer+244,nav_w,22);
        let overview=!(web||manual||sku||pda||shift||history||locks||usage||performance);
        if !authenticated||!(overview||pda){unsafe{ShowWindow(self.roster_toolbar,0);}if !authenticated{self.roster_offset.set(0);}}
        self.agent_panel.set(false);self.manual_on_overview.set(false);self.desktop_panel.set(performance);
        for h in [self.compact_agent,self.compact_pick,self.compact_resources,self.web_tools,self.web_title,self.web_empty]{unsafe{ShowWindow(h,0);}}
        for h in [self.heading,self.user_label,self.user,self.login,self.code,self.logout,self.exit,self.exit_menu,self.handoff_nav,self.background,self.update_button]{
            unsafe{ShowWindow(h,if web||manual||sku||pda||shift||history||locks||usage||performance{0}else{5});}
        }
        for h in [self.storage_open,self.storage_move,self.storage_refresh,self.storage_size,self.repair_button]{
            unsafe{ShowWindow(h,if web||!(manual||sku||pda||shift||history||locks||usage||performance){5}else{0});}
        }
        for h in [self.web_open,self.web_check,self.web_protect,self.web_stop,self.web_reset,self.viewport]{
            unsafe{ShowWindow(h,if web{5}else{0});}
        }
        for h in [self.manual_label,self.manual_status,self.manual_query,self.manual_search,self.manual_rows,self.manual_confirm,self.manual_all,self.manual_prev,self.manual_next,self.manual_page_text]{
            unsafe{ShowWindow(h,if manual{5}else{0});}
        }
        for h in [self.password_label,self.password]{unsafe{ShowWindow(h,if manual||sku||pda||shift||history||locks||usage||performance{0}else{5});}}
        for h in [self.sku_refresh,self.sku_run,self.sku_rows,self.sku_manual_grid,self.sku_manual_label,self.sku_context,self.sku_progress,self.sku_summary,self.network_config,self.network_test]{unsafe{ShowWindow(h,if sku{5}else{0});}}
        for h in [self.network,self.network_refresh]{unsafe{ShowWindow(h,if web||manual||sku||pda||shift||history||locks||usage||performance{0}else{5});}}
        for h in [self.desktop_title,self.desktop_chart]{unsafe{ShowWindow(h,if web||manual||sku||pda||shift||history||locks||usage{0}else{5});}}
        for h in [self.desktop_interval,self.desktop_values]{unsafe{ShowWindow(h,if web||manual||sku||pda||shift||history||locks||usage||performance{0}else{5});}}
        for h in [self.status,self.runtime]{unsafe{ShowWindow(h,if performance{0}else{5});}}
        let desktop_title=if performance{"HIỆU NĂNG DESKTOP · 60 MẪU GẦN NHẤT"}else{"TÀI NGUYÊN DESKTOP"};
        if read_text(self.desktop_title,128)!=desktop_title{text(self.desktop_title,desktop_title);}
        for h in [self.pda_refresh,self.pda_kick,self.pda_close,self.pda_call,self.pda_chat,self.pda_message,self.pda_resolve,self.pda_bulk,self.pda_bulk_proof,self.pda_remote,self.pda_rows,self.roster_search,self.roster_summary,self.roster_group]{unsafe{ShowWindow(h,if pda{5}else{0});}}
        for h in self.roster_filters{unsafe{ShowWindow(h,if pda{5}else{0});}}
        for h in [self.handoff_label,self.handoff_rows,self.handoff_refresh,self.handoff_send]{unsafe{ShowWindow(h,if pda{5}else{0});}}
        for h in [self.shift_status,self.shift_yes,self.shift_no,self.shift_extend,self.shift_cancel,self.shift_early]{
            unsafe{ShowWindow(h,if shift{5}else{0});}
        }
        for h in [self.history_status,self.history_grid,self.log_status,self.log_open,self.log_send,self.log_support]{unsafe{ShowWindow(h,if history{5}else{0});}}
        for h in [self.lock_status,self.lock_grid,self.lock_unlock]{unsafe{ShowWindow(h,if locks{5}else{0});}}
        for h in [self.usage_range,self.usage_refresh,self.usage_status,self.usage_local,self.usage_grid,self.usage_cards,self.usage_details,self.usage_export_mode,self.usage_export]{unsafe{ShowWindow(h,if usage{5}else{0});}}
        unsafe{ShowWindow(self.overview_fleet,if !(web||manual||sku||pda||shift||history||locks||usage||performance){5}else{0});}
        if performance{
            at(self.desktop_title,left,96,inner,30);
            unsafe{MoveWindow(self.desktop_chart,left,scale(133),inner,(r.bottom-scale(153)).max(1),1);}
        }else if usage{
            at(self.usage_range,left,96,scale(175),145);at(self.usage_refresh,left+scale(185),96,scale(145),30);at(self.usage_details,left+scale(340),96,scale(135),30);
            let export_w=(inner-gap)/2;at(self.usage_export_mode,left,135,export_w,130);at(self.usage_export,left+export_w+gap,135,inner-export_w-gap,30);
            at(self.usage_status,left,174,inner,44);at(self.usage_local,left,220,inner,44);
            at(self.status,left,267,inner,30);at(self.runtime,left,301,inner,42);
            unsafe{MoveWindow(self.usage_grid,left,scale(348),inner,(r.bottom-scale(368)).max(1),1);MoveWindow(self.usage_cards,left,scale(348),inner,(r.bottom-scale(368)).max(1),1);}
        }else if locks{at(self.lock_status,left,96,inner,32);at(self.lock_unlock,left,136,field,34);at(self.status,left,178,inner,32);at(self.runtime,left,216,inner,42);unsafe{MoveWindow(self.lock_grid,left,scale(264),inner,(r.bottom-scale(284)).max(1),1);}}
        else if history{
            at(self.history_status,left,96,inner,42);at(self.status,left,142,inner,28);at(self.runtime,left,174,inner,42);
            at(self.log_status,left,220,inner,32);
            let third=(inner-2*gap)/3;
            at(self.log_open,left,254,third,32);at(self.log_send,left+third+gap,254,third,32);
            at(self.log_support,left+2*(third+gap),254,third,32);
            unsafe{MoveWindow(self.history_grid,left,scale(292),inner,(r.bottom-scale(312)).max(1),1);}
        }else if shift{
            at(self.shift_status,left,96,inner,78);
            at(self.shift_yes,left,182,half,34);at(self.shift_no,left+half+gap,182,half,34);
            at(self.shift_extend,left,230,half,34);at(self.shift_cancel,left+half+gap,230,half,34);
            at(self.shift_early,left,278,field,34);at(self.status,left,330,inner,44);at(self.runtime,left,380,inner,42);
        }else if pda{
            at(self.status,left,96,inner,44);at(self.runtime,left,144,inner,42);
            let column=(inner-gap)/2;let right=left+column+gap;
            let left_half=(column-gap)/2;at(self.pda_kick,left,190,left_half,30);at(self.pda_call,left+left_half+gap,190,column-left_half-gap,30);
            at(self.pda_message,left,262,left_half,30);at(self.pda_chat,left+left_half+gap,262,column-left_half-gap,30);
            at(self.pda_resolve,left,298,left_half,30);at(self.pda_remote,left+left_half+gap,298,column-left_half-gap,30);
            at(self.pda_bulk_proof,left,334,column,30);
            let grid_y=self.layout_roster_toolbar(dpi,left,scale(370),inner,authenticated);
            unsafe{MoveWindow(self.pda_rows,left,grid_y,inner,(r.bottom-scale(20)-grid_y).max(1),1);}
            fit_roster_columns(self.pda_rows);
            at(self.handoff_label,right,190,column,24);at(self.handoff_refresh,right,218,column,30);at(self.handoff_send,right,254,column,30);
            unsafe{MoveWindow(self.handoff_rows,right,scale(290),column,scale(100),1);}
        }else if sku{
            at(self.sku_refresh,left,96,half,32);at(self.sku_run,left+half+gap,96,half,32);
            at(self.network_config,left,134,half,32);at(self.network_test,left+half+gap,134,half,32);
            at(self.sku_context,left,172,inner,32);at(self.sku_progress,left,206,inner,32);
            at(self.sku_summary,left,240,inner,100);
            at(self.status,left,342,inner,26);at(self.runtime,left,370,inner,42);
            let room=(r.bottom-scale(436)).max(1);
            let scheduled_h=(room*3/5).max(scale(70)).min(scale(160)).min((room-scale(54)).max(1));
            let manual_y=scale(416)+scheduled_h+scale(26);
            unsafe{MoveWindow(self.sku_rows,left,scale(416),inner,scheduled_h,1);
                MoveWindow(self.sku_manual_label,left,scale(416)+scheduled_h+scale(2),inner,scale(22),1);
                MoveWindow(self.sku_manual_grid,left,manual_y,inner,(r.bottom-scale(20)-manual_y).max(1),1);}
            fit_report_columns(self.sku_rows,[80,85,85,85,90,150],[1,1,1,1,2,4]);
            fit_report_columns(self.sku_manual_grid,[85,85,85,90,150],[1,1,1,2,4]);
        }else if manual{
            self.layout_picklist(dpi,left*96/dpi as i32,12,inner*96/dpi as i32,(r.bottom*96/dpi as i32-48).max(1));
            unsafe{ShowWindow(self.status,0);ShowWindow(self.runtime,0);}
        }else if web{
            // v195 Program.cs LayoutE143WebToolbar: 44 logical pixels,
            // one toolbar row; the embedded viewport owns all remaining space.
            // The existing Rust-only action entry points stay reachable in
            // the tools menu while full v195 control placement is reconciled.
            let x=sidebar;
            let w=(width-x).max(1);
            for h in [self.web_open,self.web_check,self.web_stop,self.storage_open,self.storage_move,self.storage_refresh,self.storage_size,self.repair_button,self.password_label,self.password,self.status,self.runtime,self.web_tools]{unsafe{ShowWindow(h,0);}}
            let measure=|h:H|scale(118).max(agent_theme::measure_label(h,scale(2048),false).0+scale(22));
            let reset=measure(self.web_reset);let protect=measure(self.web_protect);let monitor_w=if monitor{measure(self.web_monitor)}else{0};
            let total=reset+protect+scale(8)+if monitor{monitor_w+scale(8)}else{0};
            let mut action=x+(w-scale(12)-total).max(scale(4));
            at(self.web_reset,action,6,reset,31);action+=reset+scale(8);
            if monitor{at(self.web_monitor,action,6,monitor_w,31);action+=monitor_w+scale(8);}
            at(self.web_protect,action,6,protect,31);
            let title_space=(w-total-scale(30)).max(0);
            at(self.web_title,x+scale(14),5,title_space.max(1),32);
            unsafe{ShowWindow(self.web_title,if title_space>=scale(170){5}else{0});ShowWindow(self.web_monitor,if monitor{5}else{0});}
            unsafe{MoveWindow(self.viewport,x,scale(44),w,(r.bottom-scale(68)).max(1),1);}
            at(self.web_empty,x+scale(16),60,(w-scale(32)).max(1),48);
        }else if overview{
            self.layout_overview(dpi,sidebar,r.right,r.bottom,authenticated);
        }

    }
    // Source: v195 LayoutManualPicklistCard + D173E179 pager.
    // Keep existing business handlers and global page identity.
    fn layout_picklist(&self,dpi:u32,x:i32,y:i32,width:i32,height:i32){
        let scale=|v:i32|v*dpi as i32/96;
        let w=width.max(220);let h=height.max(130);
        let put=|control:H,a:i32,b:i32,c:i32,d:i32|unsafe{MoveWindow(control,scale(x+a),scale(y+b),scale(c.max(1)),scale(d.max(1)),1);};
        let bulk=self.manual_bulk.get();let compact=w<730;let inline=compact&&bulk&&w>=410;
        let grid_top=if compact&&bulk&&!inline{114}else{80};
        put(self.manual_label,12,8,(w-174).max(100),24);
        put(self.manual_prev,w-164,8,52,24);put(self.manual_page_text,w-109,8,44,24);put(self.manual_next,w-62,8,52,24);
        if compact{
            let search=((w-32)/4).clamp(75,110);
            if inline{put(self.manual_query,16,42,(w-48-search-154).max(126),30);put(self.manual_search,w-16-154-6-search,40,search,32);put(self.manual_all,w-170,40,154,32);}
            else{put(self.manual_query,16,42,(w-40-search).max(128),30);put(self.manual_search,w-16-search,40,search,32);put(self.manual_all,16,78,(w-32).min(170),30);}
        }else{
            put(self.manual_query,16,42,(w-346).max(150),30);put(self.manual_search,w-314,40,120,34);put(self.manual_all,w-176,40,160,34);
        }
        let status_h=if height<190{22}else{26};let grid_h=(h-grid_top-8-status_h-4).max(28);
        put(self.manual_rows,16,grid_top,(w-32).max(180),grid_h);
        put(self.manual_status,16,grid_top+grid_h+4,(w-32).max(180),status_h);
        unsafe{ShowWindow(self.manual_confirm,0);ShowWindow(self.manual_all,if bulk{5}else{0});}
        fit_report_columns(self.manual_rows,[110,75,90],[44,0,56]);
    }
    fn layout_overview(&self,dpi:u32,sidebar:i32,width:i32,height:i32,authenticated:bool){
        let scale=|v:i32|v*dpi as i32/96;
        let logical=|v:i32|v*96/dpi as i32;
        let x=logical(sidebar)+12;
        let w=(logical(width)-x-12).max(1);
        let h=(logical(height)-48).max(1);
        let g=overview_geometry(w,h);
        let put=|control:H,x:i32,y:i32,w:i32,h:i32|unsafe{MoveWindow(control,scale(x),scale(y),scale(w.max(1)),scale(h.max(1)),1);};
        let show=|controls:&[H],visible:bool|{for &control in controls{unsafe{ShowWindow(control,if visible{5}else{0});}}};
        let mut page=self.compact_page.get();
        if !authenticated&&page==1{page=0;self.compact_page.set(0);}
        let agent=g.wide||page==0;let pick=g.wide||page==1;let resources=g.wide||page==2;
        self.agent_panel.set(agent);self.manual_on_overview.set(pick);self.desktop_panel.set(resources);
        show(&[self.compact_agent,self.compact_pick,self.compact_resources],!g.wide);
        if !g.wide{
            let cw=(w/3).max(1);
            for (i,c) in [self.compact_agent,self.compact_pick,self.compact_resources].into_iter().enumerate(){put(c,x+i as i32*cw,12,cw,28);}
            enabled(self.compact_pick,authenticated);
        }
        let top=if g.wide{12}else{44};
        let aw=if g.wide{g.left-8}else{w};
        let ah=if g.wide{g.agent-4}else{(g.upper-32).max(1)};
        show(&[self.heading,self.user_label,self.user,self.status,self.runtime,self.update_button,self.background,self.network,self.storage_size,self.storage_open,self.web_tools],agent);
        show(&[self.password_label,self.password,self.login,self.code,self.exit],agent&&!authenticated);
        show(&[self.exit_menu,self.handoff_nav,self.repair_button,self.storage_move,self.storage_refresh,self.network_refresh,self.overview_fleet],agent&&authenticated);
        show(&[self.logout],false);
        if agent{
            let ax=x+12;let inner=(aw-24).max(1);let gap=6;
            let half=(inner-gap).max(2)/2;let q=(inner-3*gap).max(4)/4;
            text(self.heading,&if authenticated{format!("Hệ thống Agent | {}",read_text(self.user,128))}else{"Hệ thống Agent | Chưa đăng nhập".into()});
            let measured_h=|c:H,min:i32,extra:i32|min.max(logical(agent_theme::measure_label(c,scale(inner),true).1)+extra);
            let th=measured_h(self.heading,24,4);
            put(self.heading,ax,top+6,inner,th);
            if authenticated{
                show(&[self.user_label,self.user],false);
                let relay_top=top+9+th;
                let relay_h=measured_h(self.runtime,20,2);put(self.runtime,ax,relay_top,inner,relay_h);
                let status_top=relay_top+relay_h+2;let status_h=measured_h(self.status,18,2);put(self.status,ax,status_top,inner,status_h);
                let mut action_top=status_top+status_h+5;let mut action_x=0;
                for c in [self.handoff_nav,self.update_button,self.background,self.exit_menu,self.repair_button,self.storage_open,self.storage_move,self.network_refresh,self.web_tools,self.storage_refresh]{
                    if c==self.handoff_nav&&read_text(self.handoff_nav,128).is_empty(){continue;}
                    let width=(logical(agent_theme::measure_label(c,scale(1000),false).0)+24).clamp(72,inner.max(72)).min(inner);
                    if action_x>0&&action_x+width>inner{action_top+=31;action_x=0;}
                    put(c,ax+action_x,action_top,width,27);action_x+=width+gap;
                }
                let network_top=action_top+31;let network_h=measured_h(self.network,27,3);
                put(self.network,ax,network_top,inner,network_h);
                let storage_top=network_top+network_h+2;let storage_h=measured_h(self.storage_size,18,2);
                put(self.storage_size,ax,storage_top,inner,storage_h);
                let fleet_top=storage_top+storage_h+5;
                let remaining=(top+ah-fleet_top-8).max(0);
                let rows=unsafe{SendMessageW(self.overview_fleet,0x1004,0,0)}.max(1) as i32;
                put(self.overview_fleet,ax,fleet_top,inner,remaining.min(24+rows*31+3));
                fit_report_columns(self.overview_fleet,[20;6],[17,20,13,19,12,19]);
            }else{
                put(self.user_label,ax,top+24,half,18);put(self.password_label,ax+half+gap,top+24,half,18);
                put(self.user,ax,top+43,half,27);put(self.password,ax+half+gap,top+43,half,27);
                put(self.login,ax,top+74,half,28);put(self.code,ax+half+gap,top+74,half,28);
                for (i,c) in [self.update_button,self.background,self.exit,self.storage_open].into_iter().enumerate(){put(c,ax+i as i32*(q+gap),top+106,q,27);}
                put(self.status,ax,top+136,inner,24);put(self.runtime,ax,top+161,inner,30);
                put(self.network,ax,top+192,half,28);put(self.storage_size,ax+half+gap,top+192,half,28);
                show(&[self.web_tools],false);
            }
        }
        let pick_y=if g.wide{12+g.agent+4}else{top};
        let pick_h=if g.wide{(g.upper-g.agent-4).max(1)}else{(g.upper-32).max(1)};
        let manual=[self.manual_label,self.manual_status,self.manual_query,self.manual_search,self.manual_rows,self.manual_confirm,self.manual_all,self.manual_prev,self.manual_next,self.manual_page_text];
        show(&manual,pick&&authenticated);
        if pick&&authenticated{self.layout_picklist(dpi,x,pick_y,aw,pick_h);}
        show(&[self.desktop_title,self.desktop_interval,self.desktop_values,self.desktop_chart],resources);
        if resources{
            let rx=if g.wide{x+g.left+4}else{x+6};
            let rw=if g.wide{(w-g.left-10).max(1)}else{(w-12).max(1)};
            let rh=if g.wide{g.upper}else{(g.upper-32).max(1)};
            put(self.desktop_title,rx,top,rw-98,22);put(self.desktop_interval,rx+(rw-96).max(0),top,96,120);
            put(self.desktop_values,rx,top+25,rw,92);
            put(self.desktop_chart,rx,top+119,rw,(rh-123).max(1));
        }
        // The lower 60% reuses the existing in-memory roster, including its
        // source-ordered filter buttons and guarded operations.
        let y=12+g.upper+4;let rw=(w-12).max(1);let rx=x+6;
        show(&[self.pda_rows],true);
        let grid_y=self.layout_roster_toolbar(dpi,scale(rx),scale(y),scale(rw),authenticated);
        unsafe{MoveWindow(self.pda_rows,scale(rx),grid_y,scale(rw).max(1),(scale(12+h)-grid_y).max(1),1);}
        fit_roster_columns(self.pda_rows);
    }
    // D119AgentFeatures.cs LayoutD173RosterToolbar: one measured row,
    // action group right-aligned when it fits; horizontal scroll otherwise.
    fn layout_roster_toolbar(&self,dpi:u32,x:i32,y:i32,width:i32,authenticated:bool)->i32{
        let scale=|v:i32|(v*dpi as i32/96).max(1);
        let width=width.max(1);let gap=scale(4);let height=scale(28);
        let mut controls=vec![self.roster_search];controls.extend(self.roster_filters);
        controls.extend([self.pda_refresh,self.pda_close,self.roster_group]);
        if self.roster_privileged.get(){controls.push(self.pda_bulk);}
        unsafe{ShowWindow(self.pda_bulk,if authenticated&&self.roster_privileged.get(){5}else{0});}
        for &c in &controls{unsafe{ShowWindow(c,if authenticated{5}else{0});}}
        unsafe{ShowWindow(self.roster_summary,if authenticated{0}else{5});}
        if !authenticated{
            self.roster_offset.set(0);
            unsafe{ShowWindow(self.roster_toolbar,0);MoveWindow(self.roster_summary,x,y,width,height,1);}
            return y+height+gap;
        }
        let desired:Vec<i32>=controls.iter().enumerate().map(|(i,&c)|if i==0{(width/11).clamp(scale(74),scale(110))}else{(agent_theme::measure_label(c,scale(2048),false).0+scale(18)).max(scale(48))}).collect();
        let (positions,content_width)=roster_toolbar_positions(width,gap,&desired,6);
        let overflow=content_width>width;
        let offset=self.roster_offset.get().clamp(0,(content_width-width).max(0));self.roster_offset.set(offset);
        let toolbar_height=scale(if overflow{53}else{35});
        let mut info=ScrollInfo::new(0x7);info.max=content_width-1;info.page=width as u32;info.pos=offset;
        unsafe{
            MoveWindow(self.roster_toolbar,x,y,width,toolbar_height,1);
            SetScrollInfo(self.roster_toolbar,0,&info,1);
            ShowScrollBar(self.roster_toolbar,0,overflow as i32);
            for (&c,&(cx,cw)) in controls.iter().zip(&positions){MoveWindow(c,cx-offset,scale(3),cw,height,1);}
            ShowWindow(self.roster_toolbar,5);
        }
        y+toolbar_height+scale(6)
    }
    fn scroll_roster_toolbar(&self,request:u16){
        let mut info=ScrollInfo::new(0x17);
        if unsafe{GetScrollInfo(self.roster_toolbar,0,&mut info)}==0{return;}
        let limit=(info.max-info.page as i32+1).max(0);
        let step=(32*unsafe{GetDpiForWindow(self.roster_toolbar)}.max(96)as i32/96).max(1);
        self.roster_offset.set(roster_scroll_position(request,info.pos,info.track,info.page as i32,limit,step));
    }
}
fn roster_scroll_position(request:u16,pos:i32,track:i32,page:i32,limit:i32,step:i32)->i32{
    let next=match request{0=>pos-step,1=>pos+step,2=>pos-page,3=>pos+page,4|5=>track,6=>0,7=>limit,_=>pos};
    next.clamp(0,limit.max(0))
}
fn roster_toolbar_positions(width:i32,gap:i32,desired:&[i32],action_offset:usize)->(Vec<(i32,i32)>,i32){
    let width=width.max(1);let gap=gap.max(0);
    let widths:Vec<_>=desired.iter().map(|&w|w.max(1)).collect();
    let required=widths.iter().sum::<i32>()+gap*(widths.len().saturating_sub(1) as i32);
    let mut positions=Vec::with_capacity(widths.len());let mut x=0;
    for (i,&w) in widths.iter().enumerate(){
        if required<=width&&i==action_offset{x=width-widths[i..].iter().sum::<i32>()-gap*(widths.len()-i-1)as i32;}
        positions.push((x,w));x+=w+gap;
    }
    (positions,required.max(width))
}
// Source oracle: D173E179OverviewNoScroll.cs E207/E182. Pure geometry
// deliberately uses logical pixels so native DPI conversion happens once.
#[derive(Debug,PartialEq,Eq)]
struct OverviewGeometry{upper:i32,lower:i32,left:i32,agent:i32,wide:bool}
fn overview_geometry(width:i32,height:i32)->OverviewGeometry{
    let upper=height*40/100;
    OverviewGeometry{upper,lower:height-upper,left:width*70/100,agent:upper*65/100,wide:width>=1024&&upper>=375}
}
struct State{admission:UiAdmission,controls:Controls,configured:bool,busy:bool,ui_busy:Arc<AtomicBool>,authenticated:bool,
    tx:Option<Sender<Action>>,rx:Option<Receiver<Event>>,web_tab:bool,manual_tab:bool,sku_tab:bool,pda_tab:bool,shift_tab:bool,history_tab:bool,history_view:HistoryView,history_dirty:bool,lock_tab:bool,lock_rows:Vec<supra_agent_core::rate_wire::LockView>,lock_busy:bool,shift:ScheduleView,last_shift_prompt:Option<i64>,network_busy:bool,roster_busy:bool,kick_busy:bool,roster_notices:Vec<(String,Instant)>,roster_rows:Vec<supra_agent_core::picker_admin::Row>,roster_visible:Vec<supra_agent_core::picker_admin::Row>,roster_cells:Vec<[String;11]>,roster_prompt:Option<RosterPrompt>,pda_targets:Vec<Option<supra_agent_core::picker_admin::Target>>,pda_remote_targets:Vec<Option<supra_agent_core::remote_control::Target>>,own_calls:Vec<supra_agent_core::picker_admin::CallRef>,sku_ready:bool,sku_busy:bool,web_open:bool,web_locked:bool,web_window:Option<HostWindow>,visual_due:bool,visual_last:Option<Instant>,tray_available:bool,tray_recreated:u32,manual_rows:Vec<(String,&'static str)>,manual_page:usize,manual_slots:usize,manual_rendered:usize,manual_dirty:bool,last_consent_id:Option<String>,handoff_choices:Vec<(String,String)>,handoff_owner:bool,desktop:Option<desktop_resources::Lane>,desktop_tray:String,performance_tab:bool,desktop_ms:u32,desktop_active:bool,desktop_epoch:u64,usage_tab:bool,usage_allowed:bool,usage_busy:bool,usage_range:UsageWindow,usage_details:bool,usage_cache:std::collections::HashMap<UsageWindow,UsageSnapshot>,update_busy:bool,update_canceling:bool,update_repair:bool,update_percent:u8,update_ready:bool,repair_ready:bool,bundle_ready:bool,storage_measure_busy:bool,support_busy:bool,log_busy:bool,nav_offset:usize,nav_last:usize,autostart:Option<bool>,web_monitor:Option<bool>}
impl State{
    fn business_ready(&self)->bool{RELEASE_PARITY_READY||matches!(self.admission,UiAdmission::IsolatedSmoke)}
    fn manual_active(&self)->bool{self.manual_tab||(self.desktop_visible()&&!self.performance_tab&&self.controls.manual_on_overview.get())}
    fn desktop_visible(&self)->bool{!(self.web_tab||self.manual_tab||self.sku_tab||self.pda_tab||self.shift_tab||self.history_tab||self.lock_tab||self.usage_tab)}
    // E199 v195: bounded, local-only roster result notices. Never repeat a
    // provider request or alter the authoritative result to paint a notice.
    fn notify_roster(&mut self,hwnd:H,message:String){
        if !self.authenticated{return;}
        text(self.controls.runtime,&message);
        if message.trim().is_empty(){return;}
        let now=Instant::now();
        self.roster_notices.retain(|(_,until)|*until>now);
        if self.roster_notices.len()==ROSTER_NOTICE_COUNT{self.roster_notices.remove(0);}
        self.roster_notices.push((message,now+Duration::from_secs(5)));
        if unsafe{SetTimer(hwnd,ROSTER_NOTICE_TIMER,250,0)}==0{self.clear_roster_notices(hwnd);return;}
        self.layout_roster_notices(hwnd);
    }
    fn clear_roster_notices(&mut self,hwnd:H){
        self.roster_notices.clear();
        unsafe{KillTimer(hwnd,ROSTER_NOTICE_TIMER);}
        for h in self.controls.roster_notices{unsafe{ShowWindow(h,0);}text(h,"");}
    }
    fn expire_roster_notices(&mut self,hwnd:H){
        let before=self.roster_notices.len();let now=Instant::now();
        self.roster_notices.retain(|(_,until)|*until>now);
        if self.roster_notices.is_empty(){unsafe{KillTimer(hwnd,ROSTER_NOTICE_TIMER);}}
        // No repaint or relayout on an unchanged 250 ms tick.
        if before!=self.roster_notices.len(){self.layout_roster_notices(hwnd);}
    }
    fn layout_roster_notices(&self,hwnd:H){
        let dpi=unsafe{GetDpiForWindow(hwnd)}.max(96) as i32;
        let scale=|n:i32|n*dpi/96;
        let mut r=Rect::default();unsafe{GetClientRect(hwnd,&mut r);}
        let sidebar=agent_theme::sidebar_width(r.right-r.left,dpi as u32);
        let left=sidebar+scale(34);let inner=(r.right-r.left-left-scale(18)).max(scale(280));
        let column=inner;
        let bottom=r.bottom-scale(20);let available=(bottom-scale(438)-scale(8)).max(0);
        let width=(column-scale(16)).max(0).min(scale(390));
        let fit=(available/scale(52).max(1)) as usize;
        let count=if self.roster_active()&&self.authenticated&&width>0{self.roster_notices.len().min(fit)}else{0};
        let start=self.roster_notices.len()-count;
        let x=left+column-width-scale(8);
        let y=bottom-scale(8)-count as i32*scale(52);
        for (i,h) in self.controls.roster_notices.iter().copied().enumerate(){
            if i<count{
                let message=&self.roster_notices[start+i].0;
                if read_text(h,2048)!=*message{text(h,message);}
                unsafe{SetWindowPos(h,ptr::null_mut(),x,y+i as i32*scale(52),width,scale(48),0x10|0x40);}
            }else{
                unsafe{ShowWindow(h,0);}
                if !read_text(h,2048).is_empty(){text(h,"");}
            }
        }
    }
    fn manual_selected(&self)->Option<(usize,String)>{
        let list=self.controls.manual_rows;
        let n=unsafe{SendMessageW(list,0x100c,usize::MAX,2)};
        self.manual_row_at(n)
    }
    fn manual_row_at(&self,n:isize)->Option<(usize,String)>{
        if n<0||n as usize>=self.manual_rendered||self.manual_dirty||
            unsafe{SendMessageW(self.controls.manual_rows,0x1004,0,0)}!=self.manual_rendered as isize{return None;}
        let i=self.manual_page.checked_mul(self.manual_slots)?.checked_add(n as usize)?;
        let (code,status)=self.manual_rows.get(i)?;
        (*status=="READY").then(||(i,code.clone()))
    }
    fn manual_pager(&mut self){
        let list=self.controls.manual_rows;
        let pages=(self.manual_rows.len().div_ceil(self.manual_slots.max(1))).max(1);
        let show=self.authenticated&&self.manual_active()&&pages>1;
        for h in [self.controls.manual_prev,self.controls.manual_next,self.controls.manual_page_text]{
            unsafe{ShowWindow(h,if show{5}else{0});}
        }
        if !self.authenticated||!self.manual_active(){return;}
        let slots=unsafe{SendMessageW(list,0x1028,0,0)}.max(1) as usize;
        let old_start=self.manual_page.saturating_mul(self.manual_slots);
        if slots!=self.manual_slots{self.manual_slots=slots;self.manual_page=old_start/slots;self.manual_dirty=true;}
        let pages=self.manual_rows.len().div_ceil(slots).max(1);
        self.manual_page=self.manual_page.min(pages-1);
        if self.manual_dirty{
            let start=self.manual_page*slots;let end=(start+slots).min(self.manual_rows.len());
            let rows:Vec<[String;3]>=self.manual_rows[start.min(end)..end].iter().map(|(code,status)|[
                code.clone(),if *status=="READY"{"Xác nhận".into()}else{"".into()},manual_text(status).into()]).collect();
            let complete=render_report(list,&rows);
            self.manual_rendered=if complete{rows.len()}else{unsafe{SendMessageW(list,0x1009,0,0);}0};
            self.manual_dirty=!complete||self.manual_rendered!=end-start;
            if self.manual_dirty{text(self.controls.status,"Chưa hiển thị đủ trang kết quả PickList; không xác nhận dòng chưa hiển thị.");}
        }
        let visible=pages>1;
        for h in [self.controls.manual_prev,self.controls.manual_next,self.controls.manual_page_text]{unsafe{ShowWindow(h,if visible{5}else{0});}}
        text(self.controls.manual_page_text,&format!("{}/{}",self.manual_page+1,pages));
        self.update();
    }
    fn activate_manual_cell(&mut self,row:i32,column:i32){
        if column==1&&!self.busy&&!proof_open()&&self.authenticated&&self.web_open&&self.web_locked&&self.manual_active(){
            if let Some(target)=self.manual_row_at(row as isize){self.start(Action::ManualConfirm(Some(target)));}
        }
    }
    fn clear_manual_rows(&mut self){
        self.manual_rows.clear();self.manual_page=0;self.manual_rendered=0;self.manual_dirty=true;
        unsafe{SendMessageW(self.controls.manual_rows,0x1009,0,0);}
        self.controls.manual_bulk.set(false);text(self.controls.manual_status,"");
    }
    fn clear_usage(&mut self){
        self.usage_tab=false;self.usage_allowed=false;self.usage_busy=false;self.usage_details=false;self.usage_range=UsageWindow::Day;self.usage_cache.clear();agent_usage_cards::set(self.controls.usage_cards,vec![]);
        unsafe{SendMessageW(self.controls.usage_grid,0x1009,0,0);}
        text(self.controls.usage_status,"Chưa có số liệu Usage.");text(self.controls.usage_local,"");
    }
    fn show_usage(&self){
        if !self.usage_allowed{return;}
        if !self.usage_details{agent_usage_cards::set(self.controls.usage_cards,usage_view::cards(self.usage_cache.get(&UsageWindow::Day),self.usage_cache.get(&UsageWindow::Cycle),usage_guard::now_ms()));}
        if let Some(s)=self.usage_cache.get(&self.usage_range){
            let view=s.display_rows(self.usage_cache.get(&UsageWindow::Day),self.usage_cache.get(&UsageWindow::Cycle));
            if !self.usage_details||render_report(self.controls.usage_grid,&view){
                text(self.controls.usage_status,&format!("{} · Đồng bộ: {} · {} chỉ số; nguồn có thể trễ.",self.usage_range.name(),s.collected,s.rows.len()));
            }else{text(self.controls.usage_status,"Lỗi hiển thị số liệu. Dữ liệu gốc được giữ nguyên.");}
        }else{
            unsafe{SendMessageW(self.controls.usage_grid,0x1009,0,0);}
            text(self.controls.usage_status,"Chưa có số liệu cho khoảng thời gian này.");
        }
        let local=usage_guard::counts().map(|c|format!("Ước lượng cục bộ Agent, quota ngày Pacific: đọc {} · ghi {} · xóa {} · dự phòng {}/2000. Không phải billing toàn dự án.",c.reads,c.writes,c.deletes,c.resilience)).unwrap_or_else(||"Ước lượng cục bộ: N/A".into());
        text(self.controls.usage_local,&local);
    }
    fn request_usage(&mut self){
        if self.usage_allowed&&self.authenticated&&!self.usage_busy&&self.business_ready(){
            if self.tx.as_ref().is_some_and(|tx|tx.send(Action::UsageFetch(self.usage_range)).is_ok()){
                self.usage_busy=true;text(self.controls.usage_status,"Đang tải số liệu · không chặn Confirm.");
            }
            self.update();
        }
    }
    fn desktop_sample(&mut self,hwnd:H){
        if self.desktop.is_none(){
            let window=hwnd as usize;
            self.desktop=desktop_resources::Lane::start(move||{unsafe{PostMessageW(window as H,WM_WORKER,0,0);}}).ok();
        }
        if let Some(lane)=self.desktop.as_mut(){lane.sample(self.desktop_epoch);}
    }
    fn desktop_reset(&mut self){self.desktop_epoch=self.desktop_epoch.wrapping_add(1);if let Some(lane)=self.desktop.as_mut(){lane.reset();}}
    fn desktop_reap(&mut self,hwnd:H){
        if let Some((epoch,value))=self.desktop.as_mut().and_then(|lane|lane.reap()){
            if self.desktop_active&&epoch==self.desktop_epoch&&self.desktop_visible()&&self.controls.desktop_panel.get()&&unsafe{IsWindowVisible(hwnd)!=0&&IsIconic(hwnd)==0}{
                if read_text(self.controls.desktop_values,512)!=value.text{text(self.controls.desktop_values,&value.text);}
                self.desktop_tray=value.tray;
                desktop_chart::push(self.controls.desktop_chart,value.values,value.details,value.overview);
            }else if self.desktop_active{self.desktop_sample(hwnd);}
        }
    }
    fn desktop_sync(&mut self,hwnd:H,shown:bool){
        let active=shown&&unsafe{IsIconic(hwnd)==0}&&self.desktop_visible()&&self.controls.desktop_panel.get();
        if !active{if self.desktop_active{unsafe{KillTimer(hwnd,DESKTOP_TIMER);}self.desktop_active=false;self.desktop_reset();}return;}
        let sel=unsafe{SendMessageW(self.controls.desktop_interval,0x0147,0,0)};
        let ms=[1000,2000,5000,10000].get(sel as usize).copied().unwrap_or(1000);
        if !self.desktop_active||self.desktop_ms!=ms{
            if self.desktop_active{unsafe{KillTimer(hwnd,DESKTOP_TIMER);}}
            self.desktop_ms=ms;self.desktop_active=unsafe{SetTimer(hwnd,DESKTOP_TIMER,ms,0)!=0};
            self.desktop_reset();self.desktop_sample(hwnd);
        }
    }
    fn selected_lock(&self)->Option<&supra_agent_core::rate_wire::LockView>{
        if unsafe{SendMessageW(self.controls.lock_grid,0x1032,0,0)}!=1{return None;}
        let index=unsafe{SendMessageW(self.controls.lock_grid,0x100c,usize::MAX,2)};
        self.lock_rows.get(usize::try_from(index).ok()?).filter(|v|v.until>usage_guard::now_ms())
    }
    fn update_lock_button(&self){
        enabled(self.controls.lock_unlock,self.business_ready()&&self.configured&&!self.busy&&
            self.authenticated&&self.lock_tab&&!self.lock_busy&&self.selected_lock().is_some());
    }
    fn update(&self){
        let usable=self.configured&&!self.busy;
        enabled(self.controls.user,usable&&!self.authenticated);
        enabled(self.controls.password,usable);
        enabled(self.controls.login,usable&&!self.authenticated);
        enabled(self.controls.code,usable&&!self.authenticated);
        enabled(self.controls.logout,usable&&self.authenticated);
        enabled(self.controls.exit,!self.busy);enabled(self.controls.exit_menu,!self.busy&&self.authenticated);enabled(self.controls.handoff_nav,self.business_ready()&&usable&&self.authenticated&&self.handoff_owner);enabled(self.controls.background,!self.busy&&self.tray_available);
        enabled(self.controls.log_open,!self.busy);enabled(self.controls.log_send,self.business_ready()&&usable&&self.authenticated&&!self.log_busy);
        enabled(self.controls.log_support,self.business_ready()&&usable&&self.authenticated&&self.usage_allowed&&!self.support_busy);
        enabled(self.controls.overview_tab,!self.busy);enabled(self.controls.performance_tab,!self.busy);
        let can_cancel=self.update_busy&&!self.update_canceling;
        enabled(self.controls.update_button,RELEASE_PARITY_READY&&usable&&(!self.update_busy||can_cancel&&!self.update_repair));
        text(self.controls.update_button,&if self.update_busy&&!self.update_repair{
            if self.update_canceling{"Đang hủy…".into()}else{format!("Hủy tải ({}%)",self.update_percent)}
        }else if self.update_ready{"Cài bản mới".into()}else{"Cập nhật Agent".into()});
        enabled(self.controls.autostart,RELEASE_PARITY_READY&&usable&&self.autostart.is_some());
        unsafe{SendMessageW(self.controls.autostart,0xf1,usize::from(self.autostart==Some(true)),0);}
        enabled(self.controls.usage_tab,usable&&self.usage_allowed);enabled(self.controls.usage_refresh,self.business_ready()&&usable&&self.usage_allowed&&!self.usage_busy);enabled(self.controls.usage_range,usable&&self.usage_allowed&&!self.usage_busy);
        enabled(self.controls.usage_export,self.business_ready()&&usable&&self.usage_allowed&&!self.usage_busy);
        enabled(self.controls.usage_export_mode,usable&&self.usage_allowed&&!self.usage_busy);
        enabled(self.controls.web_tab,usable&&self.authenticated);
        enabled(self.controls.manual_tab,usable&&self.authenticated);
        enabled(self.controls.sku_tab,usable&&self.authenticated);
        enabled(self.controls.pda_tab,usable&&self.authenticated);enabled(self.controls.pda_refresh,self.business_ready()&&usable&&self.authenticated&&!self.roster_busy);
        let contact=self.business_ready()&&usable&&self.authenticated&&!self.kick_busy&&self.pda_targets.iter().any(Option::is_some);
        enabled(self.controls.roster_group,self.business_ready()&&usable&&self.authenticated&&!self.kick_busy&&self.roster_rows.iter().any(|r|r.1.as_ref().is_some_and(|t|t.valid())));
        enabled(self.controls.pda_call,contact);enabled(self.controls.pda_chat,contact);enabled(self.controls.pda_message,contact);
        enabled(self.controls.pda_resolve,contact&&!self.own_calls.is_empty());
        let bulk=self.business_ready()&&usable&&self.authenticated&&self.usage_allowed&&!self.kick_busy;
        let remote=self.business_ready()&&usable&&self.authenticated&&!self.kick_busy&&self.pda_remote_targets.iter().flatten().any(|t|matches!(t,supra_agent_core::remote_control::Target::Web{..})||self.usage_allowed);
        enabled(self.controls.pda_remote,remote);enabled(self.controls.pda_bulk,bulk);enabled(self.controls.pda_bulk_proof,bulk||remote);
        enabled(self.controls.pda_close,self.business_ready()&&usable&&self.authenticated&&!self.kick_busy);
        enabled(self.controls.pda_kick,self.business_ready()&&usable&&self.authenticated&&!self.kick_busy&&self.pda_targets.iter().any(Option::is_some));
        let handoff=self.business_ready()&&usable&&self.authenticated&&self.handoff_owner;
        enabled(self.controls.handoff_refresh,handoff);enabled(self.controls.handoff_send,handoff&&!self.handoff_choices.is_empty());enabled(self.controls.handoff_rows,handoff);
        enabled(self.controls.shift_tab,usable&&self.authenticated);enabled(self.controls.history_tab,usable&&self.authenticated);
        enabled(self.controls.lock_tab,usable&&self.authenticated&&!self.lock_rows.is_empty());
        self.update_lock_button();
        let shift=self.business_ready()&&usable&&self.authenticated;
        enabled(self.controls.shift_yes,shift&&self.shift.prompt.is_some());
        enabled(self.controls.shift_no,shift&&self.shift.prompt.is_some());
        enabled(self.controls.shift_extend,shift&&self.shift.extend);
        enabled(self.controls.shift_cancel,shift&&self.shift.cancel);
        enabled(self.controls.shift_early,shift&&self.shift.early);
        enabled(self.controls.network_refresh,self.business_ready()&&usable&&self.authenticated&&!self.network_busy);
        enabled(self.controls.network_config,self.business_ready()&&usable&&self.authenticated&&!self.sku_busy);
        enabled(self.controls.quick_network,self.business_ready()&&usable&&self.authenticated&&!self.sku_busy);enabled(self.controls.quick_log,!self.busy);
        enabled(self.controls.network_test,self.business_ready()&&usable&&self.authenticated&&!self.sku_busy);
        enabled(self.controls.sku_refresh,self.business_ready()&&usable&&self.authenticated&&!self.sku_busy);
        enabled(self.controls.sku_run,self.business_ready()&&usable&&self.authenticated&&self.sku_ready&&!self.sku_busy);
        let manual=usable&&self.authenticated&&self.web_open&&self.web_locked;
        enabled(self.controls.manual_query,manual);enabled(self.controls.manual_search,manual);
        enabled(self.controls.manual_rows,manual);
        enabled(self.controls.manual_confirm,manual&&self.manual_selected().is_some());
        text(self.controls.manual_label,if manual{"Xử lý PickList | Sẵn sàng"}else{"Xử lý PickList | Chưa sẵn sàng"});
        let pages=self.manual_rows.len().div_ceil(self.manual_slots.max(1)).max(1);
        enabled(self.controls.manual_prev,manual&&!self.manual_dirty&&self.manual_page>0);
        enabled(self.controls.manual_next,manual&&!self.manual_dirty&&self.manual_page+1<pages);
        enabled(self.controls.manual_all,manual&&self.manual_rows.len()>=2&&self.manual_rows.iter().any(|(_,s)|*s=="READY"));
        enabled(self.controls.storage_open,!self.busy);
        enabled(self.controls.web_monitor,RELEASE_PARITY_READY&&usable&&self.authenticated&&self.web_monitor.is_some());
        text(self.controls.web_monitor,if self.web_monitor==Some(true){"Giám sát Web: BẬT"}else{"Giám sát Web: TẮT"});
        enabled(self.controls.web_reset,RELEASE_PARITY_READY&&usable&&self.authenticated&&!self.sku_busy&&!self.update_busy&&!self.storage_measure_busy&&!self.update_ready&&!self.repair_ready);
        enabled(self.controls.storage_move,RELEASE_PARITY_READY&&usable&&self.authenticated&&!self.sku_busy&&!self.update_busy&&!self.storage_measure_busy&&!self.update_ready&&!self.repair_ready);
        enabled(self.controls.storage_refresh,RELEASE_PARITY_READY&&usable&&!self.storage_measure_busy&&!self.update_busy);
        enabled(self.controls.repair_button,RELEASE_PARITY_READY&&usable&&!self.web_open&&
            (can_cancel&&self.update_repair||self.authenticated&&!self.bundle_ready&&!self.update_busy));
        text(self.controls.repair_button,&if self.update_busy&&self.update_repair{
            if self.update_canceling{"Đang hủy…".into()}else{format!("Hủy tải ({}%)",self.update_percent)}
        }else if self.repair_ready{"Cài lại Web Agent".into()}else{"Tải Web Agent".into()});
        enabled(self.controls.web_open,usable&&self.authenticated&&!self.web_open&&(!RELEASE_PARITY_READY||self.bundle_ready));
        for h in [self.controls.web_check,self.controls.web_protect,self.controls.web_stop]{
            enabled(h,usable&&self.authenticated&&self.web_open);
        }
        text(self.controls.web_protect,if self.web_locked{"Mở khóa Web"}else{"Bảo vệ Web"});
    }
    fn cancel_visual_probe(&mut self,hwnd:H){
        if self.visual_due{unsafe{KillTimer(hwnd,VISUAL_PROBE_TIMER);}self.visual_due=false;}
    }
    fn schedule_visual_probe(&mut self,hwnd:H){
        if !RELEASE_PARITY_READY||!self.authenticated||!self.web_tab||self.web_window.is_none()||
            self.visual_due||unsafe{IsWindowVisible(hwnd)}==0||unsafe{IsIconic(hwnd)}!=0||
            self.visual_last.is_some_and(|at|at.elapsed()<Duration::from_secs(120)){return;}
        self.visual_due=unsafe{SetTimer(hwnd,VISUAL_PROBE_TIMER,1600,0)}!=0;
    }
    fn run_visual_probe(&mut self,hwnd:H){
        if !self.visual_due{return;}self.cancel_visual_probe(hwnd);
        if !RELEASE_PARITY_READY||!self.authenticated||!self.web_tab||unsafe{IsWindowVisible(hwnd)}==0||
            unsafe{IsIconic(hwnd)}!=0{return;}
        let Some(host)=self.web_window.as_ref()else{return;};
        self.visual_last=Some(Instant::now());
        let report=host.visual_probe(self.controls.viewport as usize,hwnd as usize);
        if let Some(tx)=self.tx.as_ref(){let _=tx.send(Action::VisualDiagnostic(host.clone(),report));}
    }
    fn layout(&mut self,hwnd:H,wake:bool){
        if !self.desktop_visible(){self.performance_tab=false;}
        desktop_chart::set_detail(self.controls.desktop_chart,self.performance_tab);
        let nav=if self.web_tab{self.controls.web_tab}else if self.manual_tab{self.controls.manual_tab}else if self.sku_tab{self.controls.sku_tab}else if self.pda_tab{self.controls.pda_tab}else if self.shift_tab{self.controls.shift_tab}else if self.history_tab{self.controls.history_tab}else if self.lock_tab{self.controls.lock_tab}else if self.usage_tab{self.controls.usage_tab}else if self.performance_tab{self.controls.performance_tab}else{self.controls.overview_tab};
        let buttons=self.controls.nav_buttons(self.authenticated,!self.lock_rows.is_empty(),self.usage_allowed);
        let dpi=unsafe{GetDpiForWindow(hwnd)}.max(96)as i32;let mut bounds=Rect::default();unsafe{GetClientRect(hwnd,&mut bounds);}
        let available=(bounds.bottom*96/dpi-24-271).max(48)-12;
        let (mut offset,capacity,_)=nav_window(available,buttons.len(),self.nav_offset);
        if self.nav_last!=nav as usize{
            if let Some(index)=buttons.iter().position(|h|*h==nav){
                if index<offset{offset=index;}else if index>=offset+capacity{offset=index+1-capacity;}
            }
            self.nav_last=nav as usize;
        }
        self.nav_offset=nav_window(available,buttons.len(),offset).0;
        self.controls.manual_bulk.set(self.manual_rows.len()>=2&&self.manual_rows.iter().any(|(_,s)|*s=="READY"));
        self.controls.roster_privileged.set(self.usage_allowed);
        self.controls.layout(hwnd,self.web_tab,self.manual_tab,self.sku_tab,self.pda_tab,self.shift_tab,self.history_tab,self.lock_tab,!self.lock_rows.is_empty(),self.usage_tab,self.usage_allowed,self.performance_tab,self.authenticated,self.nav_offset,self.authenticated&&self.web_monitor.is_some());
        let mode=agent_theme::choice().index() as isize;
        unsafe{if SendMessageW(self.controls.theme_track,0x400,0,0)!=mode{SendMessageW(self.controls.theme_track,0x405,1,mode);}InvalidateRect(self.controls.theme_icons,ptr::null(),1);}
        agent_theme::select(nav,if self.roster_active()&&self.authenticated{self.controls.roster_filters[self.controls.roster_filter.get()]}else{ptr::null_mut()});
        unsafe{ShowWindow(self.controls.usage_grid,if self.usage_tab&&self.usage_details{5}else{0});ShowWindow(self.controls.usage_cards,if self.usage_tab&&!self.usage_details{5}else{0});ShowWindow(self.controls.usage_range,if self.usage_tab&&self.usage_details{5}else{0});}
        text(self.controls.usage_details,if self.usage_details{"Thẻ chỉ số"}else{"Bảng số liệu"});
        unsafe{ShowWindow(self.controls.web_monitor,if self.web_tab&&self.authenticated&&self.web_monitor.is_some(){5}else{0});ShowWindow(self.controls.web_empty,if self.web_tab&&self.web_window.is_none(){5}else{0});}
        unsafe{ShowWindow(self.controls.pda_bulk,if self.roster_active()&&self.authenticated&&self.usage_allowed{5}else{0});ShowWindow(self.controls.log_support,if self.history_tab&&self.authenticated&&self.usage_allowed{5}else{0});}
        self.layout_roster_notices(hwnd);
        unsafe{ShowWindow(self.controls.handoff_nav,if self.authenticated&&self.handoff_owner&&self.desktop_visible()&&!self.performance_tab&&self.controls.agent_panel.get(){5}else{0});}
        let mut fleet_bounds=Rect::default();unsafe{GetClientRect(self.controls.overview_fleet,&mut fleet_bounds);ShowWindow(self.controls.overview_fleet,if self.authenticated&&self.desktop_visible()&&!self.performance_tab&&self.controls.agent_panel.get()&&fleet_bounds.bottom>=46*dpi/96{5}else{0});}
        self.manual_pager();
        self.desktop_sync(hwnd,unsafe{IsWindowVisible(hwnd)!=0});
        if self.history_tab{
            if self.history_dirty{self.history_dirty=!render_history(self.controls.history_grid,self.controls.history_status,&self.history_view);}
            else{history_fit_columns(self.controls.history_grid,&self.history_view);}
        }
        if !self.web_tab||!self.authenticated||self.web_window.is_none(){self.cancel_visual_probe(hwnd);}
        if let Some(window)=self.web_window.as_mut(){
            if self.web_tab{
                let mut r=Rect::default();unsafe{GetClientRect(self.controls.viewport,&mut r);}
                if window.embed(self.controls.viewport as usize,r.right-r.left,r.bottom-r.top).is_err(){
                    text(self.controls.web_empty,"Chưa thể ghim Web Agent vào cửa sổ hiện tại.");unsafe{ShowWindow(self.controls.web_empty,5);}
                    text(self.controls.status,"Chưa thể ghim Web Agent vào cửa sổ hiện tại.");
                }else if wake{let _=window.presentation_sync();}
            }else{let _=window.hide();}
        }
        if wake{self.schedule_visual_probe(hwnd);}
    }
    fn restore_from_tray(&mut self,hwnd:H){
        // Presentation only: keep the original Agent HWND and owned Host/profile.
        // The Host sync is the existing presentation message, not a navigation.
        restore_presentation(hwnd);self.layout(hwnd,true);
    }
    fn tray_event(&mut self,hwnd:H,event:isize){
        if proof_open(){return;}
        match event{
            0x203=>self.restore_from_tray(hwnd), // WM_LBUTTONDBLCLK
            0x205=>match tray_menu(hwnd,RELEASE_PARITY_READY&&self.authenticated&&self.usage_allowed,self.support_busy,&self.desktop_tray){ // WM_RBUTTONUP, legacy notify callback
                Some(ID_TRAY_OPEN)=>self.restore_from_tray(hwnd),
                Some(id @ (ID_LOG_OPEN|ID_LOG_SEND|ID_SUPPORT_LOG))=>{
                    self.restore_from_tray(hwnd);
                    if id!=ID_LOG_OPEN{
                        if !self.authenticated{text(self.controls.status,"Cần đăng nhập để gửi nhật ký.");return;}
                        self.command(hwnd,ID_HISTORY_TAB);
                    }
                    self.command(hwnd,id);
                },
                Some(ID_EXIT)=>{self.restore_from_tray(hwnd);self.command(hwnd,ID_EXIT);},
                _=>{},
            },
            _=>{},
        }
    }
    fn start(&mut self,action:Action){
        if self.busy||!self.configured{return;}
        // Publish admission before enqueueing; a concurrent HA read must
        // see the operator action even before this worker starts it.
        self.ui_busy.store(true,Ordering::Release);
        let sent=self.tx.as_ref().is_some_and(|tx|tx.send(action).is_ok());
        if sent{self.busy=true;text(self.controls.status,"Đang xử lý…");}
        else{self.ui_busy.store(false,Ordering::Release);self.configured=false;text(self.controls.status,"Tiến trình xác thực không khả dụng.");}
        self.update();
    }
    fn roster_active(&self)->bool{self.pda_tab||(self.desktop_visible()&&!self.performance_tab)}
    fn render_roster(&mut self,hwnd:H){
        use supra_agent_core::roster_view as v;
        let counts=v::counts(&self.roster_rows);
        let web=self.roster_rows.iter().filter_map(|r|r.3.as_ref()).filter(|d|d.kind==v::Filter::Web).collect::<Vec<_>>();
        let online=web.iter().filter(|d|d.connected==Some(true)).count();let known=web.iter().filter(|d|d.connected.is_some()).count();
        let evidence=if known==0{"—/—".into()}else{format!("{online}/{known}")};
        text(self.controls.roster_summary,&format!("Phiên ghi nhận: {} · Agent {} · Web {} (online {}) · Picker {} · Reporter {} · nguồn chưa xác minh không tính",counts[0],counts[1],counts[2],evidence,counts[3],counts[4]));
        let labels=[format!("Tất cả ({}{})",if known==0{"≥"}else{""},counts[0]),format!("Agent ({})",counts[1]),format!("Web ({evidence})"),format!("Picker ({})",counts[3]),if known==0&&counts[4]==0{"Reporter (—)".into()}else{format!("Reporter ({})",counts[4])}];
        let mut changed=false;
        for (&c,label) in self.controls.roster_filters.iter().zip(&labels){if read_text(c,128)!=*label{text(c,label);changed=true;}}
        if changed&&self.roster_active(){self.layout(hwnd,false);}
        let filter=v::Filter::ALL[self.controls.roster_filter.get()];
        let query=read_text(self.controls.roster_search,160);
        let mut rows=self.roster_rows.iter().filter(|r|roster_visible(r,filter,&query)).cloned().collect::<Vec<_>>();v::ordered(&mut rows);
        let now=usage_guard::now_ms();
        let cells=rows.iter().map(|row|roster_action_cells(row,&self.own_calls,self.usage_allowed,now)).collect::<Vec<_>>();
        if rows==self.roster_visible&&cells==self.roster_cells{return;}
        let prior=self.selected_pickers().unwrap_or_default();let remote=self.selected_remote();
        let top=usize::try_from(unsafe{SendMessageW(self.controls.pda_rows,0x1027,0,0)}).ok().and_then(|i|self.roster_visible.get(i)).and_then(|old|roster_anchor(old,&rows));
        let same_order=rows.len()==self.roster_visible.len()&&rows.iter().zip(&self.roster_visible).all(|(a,b)|same_roster_identity(b,a));
        let complete=if same_order{
            update_report_cells(self.controls.pda_rows,&self.roster_cells,&cells)||render_report(self.controls.pda_rows,&cells)
        }else{render_report(self.controls.pda_rows,&cells)};
        self.pda_remote_targets.clear();self.pda_targets.clear();self.roster_visible.clear();self.roster_cells.clear();
        if !complete{
            unsafe{SendMessageW(self.controls.pda_rows,0x1009,0,0);}
            text(self.controls.roster_summary,"Danh sách chưa hiển thị đầy đủ; không thao tác phiên.");
            text(self.controls.status,"Danh sách chưa hiển thị đầy đủ; không thao tác phiên.");
        }else{
            self.pda_targets=rows.iter().map(|r|r.1.clone()).collect();
            self.pda_remote_targets=rows.iter().map(|r|r.2.clone()).collect();
            self.roster_visible=rows;self.roster_cells=cells;
            let select=|i:usize|{
                let mut item:ListItem=unsafe{std::mem::zeroed()};item.state=2;item.state_mask=2;
                unsafe{SendMessageW(self.controls.pda_rows,0x102b,i,&item as *const _ as isize);}
            };
            for p in prior{if let Some(i)=self.pda_targets.iter().position(|t|t.as_ref().is_some_and(|t|t.same(&p))){select(i);}}
            if let Some(t)=remote{if let Some(i)=self.pda_remote_targets.iter().position(|x|x.as_ref()==Some(&t)){select(i);}}
            if let Some(i)=top{restore_report_top(self.controls.pda_rows,i);}
        }
        self.update();
    }
    fn clear_roster_rows(&mut self){
        self.roster_rows.clear();self.roster_visible.clear();self.roster_cells.clear();self.roster_prompt=None;self.pda_targets.clear();self.pda_remote_targets.clear();
        unsafe{SendMessageW(self.controls.pda_rows,0x1009,0,0);SendMessageW(self.controls.overview_fleet,0x1009,0,0);}
        self.controls.roster_filter.set(0);
        for (&c,label) in self.controls.roster_filters.iter().zip(["Tất cả (—)","Agent (—)","Web (—/—)","Picker (—)","Reporter (—)"]){text(c,label);}
        text(self.controls.roster_search,"");text(self.controls.roster_summary,"Danh sách phiên chưa xác minh");
    }
    fn roster_row_at(&self,index:i32)->Option<&supra_agent_core::picker_admin::Row>{
        if index<0||unsafe{SendMessageW(self.controls.pda_rows,0x1004,0,0)}!=self.roster_visible.len() as isize{return None;}
        let row=self.roster_visible.get(index as usize)?;
        // Require unique current identity, not the same numeric row after a refresh.
        roster_anchor(row,&self.roster_rows)?;Some(row)
    }
    fn activate_roster_cell(&mut self,hwnd:H,index:i32,column:i32,details:bool){
        use supra_agent_core::remote_control::{Target as RemoteTarget,Action as RemoteAction};
        if !self.authenticated||!self.roster_active()||proof_open(){return;}
        let Some(row)=self.roster_row_at(index).cloned()else{return;};
        if details{
            let cells=supra_agent_core::roster_view::grid_cells(&row);
            let labels=["Nhà thầu","Mã nhân viên / User","Họ và tên","Vị trí","Phiên bản / Kênh","Đăng nhập","Hoạt động gần nhất","Trạng thái"];
            let lines=labels.iter().zip(cells.iter()).map(|(label,value)|format!("{label}: {value}")).collect::<Vec<_>>().join("\r\n");
            unsafe{MessageBoxW(hwnd,wide(&lines).as_ptr(),wide("Chi tiết phiên hoạt động").as_ptr(),0x40);}return;
        }
        if self.busy||self.kick_busy||!self.business_ready()||!(8..=10).contains(&column){return;}
        let now=usage_guard::now_ms();
        let cells=roster_action_cells(&row,&self.own_calls,self.usage_allowed,now);
        if cells[column as usize].is_empty(){return;}
        match column{
            8=>{
                if let Some(target)=row.1{
                    let question=format!("Kích User sẽ thu hồi phiên PDA hiện tại của {} và xóa khỏi danh sách trên toàn bộ Agent. Tiếp tục?",target.label);
                    if unsafe{MessageBoxW(hwnd,wide(&question).as_ptr(),wide("Xác nhận Kích User · bước 1/2").as_ptr(),0x134)}==6&&
                        unsafe{MessageBoxW(hwnd,wide("Xác nhận lần 2: Picker sẽ phải đăng nhập lại trước khi gửi PickList mới.").as_ptr(),wide("Xác nhận Kích User · bước 2/2").as_ptr(),0x134)}==6{self.start(Action::PickerKick(target));}
                }else if let Some(target)=row.2{
                    let action=match &target{
                        RemoteTarget::Web{..}=>None,
                        RemoteTarget::Agent{..}=>{
                            if !self.usage_allowed{return;}
                            match unsafe{MessageBoxW(hwnd,wide("Yes: Kích User đăng xuất.\nNo: Tắt chương trình Agent đích.\nCancel: Hủy.").as_ptr(),wide("Kích Agent đích").as_ptr(),0x223)}{6=>Some(RemoteAction::Logout),7=>Some(RemoteAction::Exit),_=>return}
                        }
                    };
                    self.prompt_roster(hwnd,ProofKind::RosterRemote,RosterPrompt::Remote(target,action));
                }
            },
            9=>if let Some(target)=row.1{
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                if !active.iter().any(|t|t.same(&target)){return;}
                self.prompt_roster(hwnd,ProofKind::RosterChoice,RosterPrompt::ChoiceSingle(target));
            },
            10=>if let Some(target)=row.1{
                let Some(call)=self.own_calls.iter().find(|c|c.user==target.user&&c.until>now).cloned()else{return;};
                if unsafe{MessageBoxW(hwnd,wide(&format!("Kết thúc yêu cầu Liên hệ picker của {}? Cảnh báo trên PDA sẽ đóng; nút gọi vẫn khóa đủ 60 giây.",target.label)).as_ptr(),wide("Xác nhận kết thúc Liên hệ picker").as_ptr(),0x124)}==6{self.start(Action::CallResolve(call));}
            },
            _=>{}
        }
    }
    fn prompt_roster(&mut self,hwnd:H,kind:ProofKind,pending:RosterPrompt){
        if self.busy||!self.authenticated||proof_open(){return;}
        self.roster_prompt=None;text(self.controls.password,"");text(self.controls.pda_bulk_proof,"");
        let target=match &pending{RosterPrompt::ChoiceSingle(t)|RosterPrompt::Chat(t)=>Some(t.label.clone()),RosterPrompt::ChoiceGroup(t)|RosterPrompt::GroupChat(t)=>Some(format!("{} Picker",t.len())),_=>None};
        if show_proof_target(hwnd,read_text(self.controls.user,128),kind,target.as_deref()).is_ok(){self.roster_prompt=Some(pending);}
        else{text(self.controls.status,"Không mở được hộp xác nhận; chưa thực hiện thao tác.");}
    }
    fn selected_indices(&self)->Option<Vec<i32>>{
        let count=unsafe{SendMessageW(self.controls.pda_rows,0x1032,0,0)};
        if count<0||count as usize>self.pda_targets.len(){return None;}
        let mut indices=Vec::with_capacity(count as usize);let mut last=-1isize;
        for _ in 0..count{
            let i=unsafe{SendMessageW(self.controls.pda_rows,0x100c,last as usize,2)};
            if i<=last||i<0||i as usize>=self.pda_targets.len(){return None;}
            indices.push(i as i32);last=i;
        }
        if unsafe{SendMessageW(self.controls.pda_rows,0x100c,last as usize,2)}!=-1{return None;}
        Some(indices)
    }
    fn selected_pickers(&self)->Option<Vec<supra_agent_core::picker_admin::Target>>{Some(self.selected_indices()?.into_iter().filter_map(|i|usize::try_from(i).ok().and_then(|i|self.pda_targets.get(i)).and_then(|t|t.clone())).collect())}
    fn selected_remote(&self)->Option<supra_agent_core::remote_control::Target>{let ids=self.selected_indices()?;if ids.len()!=1{return None;}self.pda_remote_targets.get(usize::try_from(ids[0]).ok()?)?.clone()}
    fn password(&self)->SecretText{
        let result=SecretText(read_text(self.controls.password,1024));
        text(self.controls.password,"");result
    }
    fn prompt_proof(&mut self,hwnd:H,kind:ProofKind){
        if !self.authenticated||self.busy||proof_open(){return;}
        self.roster_prompt=None;text(self.controls.password,"");text(self.controls.pda_bulk_proof,"");
        let user=read_text(self.controls.user,128);
        if show_proof(hwnd,user,kind).is_err(){text(self.controls.status,"Không mở được hộp xác thực; chưa thực hiện thao tác.");}
    }
    fn accept_proof(&mut self,hwnd:H){
        let ready=PROOF_READY.with(|s|s.borrow_mut().take());
        let Some((user,kind,mut proof))=ready else{if !proof_open(){self.roster_prompt=None;}return;};
        let pending=self.roster_prompt.take();
        if !self.configured||!self.authenticated||self.busy||read_text(self.controls.user,128)!=user{return;}
        let allowed=match kind{
            ProofKind::Logout|ProofKind::Exit=>true,
            ProofKind::UnlockWeb=>self.web_open&&self.web_locked,
            ProofKind::StopWeb=>self.web_open,
            ProofKind::ResetWeb=>RELEASE_PARITY_READY&&!self.sku_busy&&!self.update_busy&&!self.storage_measure_busy&&!self.update_ready&&!self.repair_ready,
            ProofKind::Sku=>self.business_ready()&&self.sku_tab&&self.sku_ready&&!self.sku_busy,
            ProofKind::Bulk(n)=>n>0&&self.business_ready()&&self.roster_active()&&self.usage_allowed&&!self.kick_busy,
            ProofKind::RosterRemote|ProofKind::RosterChoice|ProofKind::RosterChat=>self.business_ready()&&self.roster_active()&&!self.kick_busy,
        };
        if !allowed{return;}
        match (kind,pending){
            (ProofKind::RosterRemote,Some(RosterPrompt::Remote(target,action)))=>{
                let role_ok=match &target{ supra_agent_core::remote_control::Target::Web{..}=>action.is_none(),supra_agent_core::remote_control::Target::Agent{..}=>self.usage_allowed&&action.is_some()};
                if role_ok&&target.valid()&&self.roster_rows.iter().filter(|r|r.2.as_ref()==Some(&target)).count()==1{self.start(Action::RemoteIssue(target,action,proof));}
            },
            (ProofKind::RosterChoice,Some(RosterPrompt::ChoiceSingle(target)))=>{
                use supra_agent_core::picker_admin::ContactKind;
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                if !active.iter().any(|t|t.same(&target)){return;}
                if proof.0=="call"{
                    if unsafe{MessageBoxW(hwnd,wide(&format!("Gọi {} về bàn chuyên viên? Sau khi gửi, nút gọi sẽ khóa đủ 60 giây để tránh gửi lặp.",target.label)).as_ptr(),wide("Xác nhận gọi Picker").as_ptr(),0x124)}==6{self.start(Action::PickerContact(vec![target],ContactKind::Call));}
                }else if proof.0=="chat"{self.prompt_roster(hwnd,ProofKind::RosterChat,RosterPrompt::Chat(target));}
            },
            (ProofKind::RosterChoice,Some(RosterPrompt::ChoiceGroup(targets)))=>{
                use supra_agent_core::picker_admin::ContactKind;
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                if targets.is_empty()||!targets.iter().all(|t|active.iter().any(|a|a.same(t))){return;}
                if proof.0=="call"{
                    if unsafe{MessageBoxW(hwnd,wide(&format!("GỌI VỀ BÀN cho {} Picker?\nMỗi Picker nhận một thông báo trên phiên riêng; số ghi Firestore theo số người nhận.",targets.len())).as_ptr(),wide("Xác nhận liên hệ nhóm").as_ptr(),0x134)}==6{self.start(Action::PickerContact(targets,ContactKind::Call));}
                }else if proof.0=="chat"{self.prompt_roster(hwnd,ProofKind::RosterChat,RosterPrompt::GroupChat(targets));}
            },
            (ProofKind::RosterChat,Some(RosterPrompt::Chat(target)))=>{
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                let message=proof.0.trim();
                if active.iter().any(|t|t.same(&target))&&supra_agent_core::picker_admin::valid_message(message){
                    let message=message.to_owned();self.start(Action::PickerContact(vec![target],supra_agent_core::picker_admin::ContactKind::Chat(message)));
                }
            },
            (ProofKind::RosterChat,Some(RosterPrompt::GroupChat(targets)))=>{
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                let message=proof.0.trim();
                if !targets.is_empty()&&targets.iter().all(|t|active.iter().any(|a|a.same(t)))&&supra_agent_core::picker_admin::valid_message(message){
                    if unsafe{MessageBoxW(hwnd,wide(&format!("GỬI TIN CHUNG cho {} Picker?\nMỗi Picker nhận một thông báo trên phiên riêng; số ghi Firestore theo số người nhận.",targets.len())).as_ptr(),wide("Xác nhận liên hệ nhóm").as_ptr(),0x134)}==6{
                        self.start(Action::PickerContact(targets,supra_agent_core::picker_admin::ContactKind::Chat(message.to_owned())));
                    }
                }
            },
            (ProofKind::RosterRemote|ProofKind::RosterChoice|ProofKind::RosterChat,_)=>{},
            _=>if let Some(action)=kind.action(proof){self.start(action);},
        }
    }
    fn command(&mut self,hwnd:H,id:u16){
        if proof_open(){return;}
        if matches!(id,ID_THEME_LIGHT|ID_THEME_AUTO|ID_THEME_DARK){
            let mode=match id{ID_THEME_LIGHT=>agent_theme::Choice::Light,ID_THEME_DARK=>agent_theme::Choice::Dark,_=>agent_theme::Choice::Auto};
            if agent_theme::choice()!=mode{if agent_theme::choose(hwnd,mode).is_err(){text(self.controls.status,"Không lưu được lựa chọn giao diện.");}else{self.layout(hwnd,false);}}
            return;
        }
        if self.busy{return;}
        if matches!(id,ID_COMPACT_AGENT|ID_COMPACT_PICK|ID_COMPACT_RESOURCES)&&self.desktop_visible()&&!self.performance_tab{
            if id==ID_COMPACT_PICK&&!self.authenticated{return;}
            self.controls.compact_page.set(match id{ID_COMPACT_PICK=>1,ID_COMPACT_RESOURCES=>2,_=>0});self.layout(hwnd,false);return;
        }
        if id==ID_NAV_UP||id==ID_NAV_DOWN{self.nav_offset=if id==ID_NAV_UP{self.nav_offset.saturating_sub(1)}else{self.nav_offset.saturating_add(1)};self.layout(hwnd,false);return;}
        if matches!(id,ID_OVERVIEW|ID_WEB_TAB|ID_MANUAL_TAB|ID_SKU_TAB|ID_PDA_TAB|ID_SHIFT_TAB|ID_HISTORY_TAB|ID_LOCK_TAB){self.usage_tab=false;}
        if matches!(id,ID_OVERVIEW|ID_WEB_TAB|ID_MANUAL_TAB|ID_SKU_TAB|ID_PDA_TAB|ID_SHIFT_TAB|ID_LOCK_TAB){self.history_tab=false;}
        if matches!(id,ID_OVERVIEW|ID_WEB_TAB|ID_MANUAL_TAB|ID_SKU_TAB|ID_PDA_TAB|ID_SHIFT_TAB|ID_HISTORY_TAB){self.lock_tab=false;}
        match id{
            ID_QUICK_NETWORK=>self.command(hwnd,ID_NETWORK_CONFIG),
            ID_QUICK_LOG=>{
                let options=[(ID_LOG_SEND,self.controls.log_send,"Gửi Logs"),(ID_LOG_OPEN,self.controls.log_open,"Mở file Logs"),(ID_SUPPORT_LOG,self.controls.log_support,"Yêu cầu log toàn hệ thống")];
                let chosen=unsafe{let menu=CreatePopupMenu();let mut rect=Rect::default();if menu.is_null(){0}else{
                    for (id,h,label) in options{AppendMenuW(menu,if IsWindowEnabled(h)!=0{0}else{1},id as usize,wide(label).as_ptr());}
                    let id=if GetWindowRect(self.controls.quick_log,&mut rect)!=0{TrackPopupMenu(menu,0x0102,rect.left,rect.bottom,0,hwnd,ptr::null())}else{0};DestroyMenu(menu);id
                }} as u16;
                if options.iter().any(|(id,h,_)|*id==chosen&&unsafe{IsWindowEnabled(*h)!=0}){
                    if chosen!=ID_LOG_SEND||unsafe{MessageBoxW(hwnd,wide("Gửi nhật ký chẩn đoán hiện có?").as_ptr(),wide("Xác nhận gửi Logs").as_ptr(),0x124)}==6{self.command(hwnd,chosen);}
                }
            },
            ID_AUTOSTART if RELEASE_PARITY_READY&&self.configured=>{
                if let Some(current)=self.autostart{
                    let desired=!current;
                    let prompt=if desired{"Bật tự khởi động Agent Rust khi đăng nhập Windows?"}else{"Tắt tự khởi động Agent Rust khi đăng nhập Windows?"};
                    if unsafe{MessageBoxW(hwnd,wide(prompt).as_ptr(),wide("Xác nhận tự khởi động").as_ptr(),0x00000124)}==6{
                        match supra_agent_core::windows_startup::set_enabled(desired){
                            Ok(v)=>{self.autostart=Some(v);text(self.controls.status,"Đã xác minh cài đặt tự khởi động Rust.");},
                            Err(_)=>{self.autostart=supra_agent_core::windows_startup::read_enabled().ok();text(self.controls.status,"Không xác minh được thay đổi tự khởi động.");}
                        }
                        self.update();
                    }
                }
            },
            ID_UPDATE|ID_WEB_REPAIR if RELEASE_PARITY_READY&&self.configured&&self.update_busy&&!self.update_canceling&&
                ((id==ID_WEB_REPAIR)==self.update_repair)=>{
                if self.tx.as_ref().is_some_and(|tx|tx.send(Action::UpdateCancel).is_ok()){
                    self.update_canceling=true;text(self.controls.status,"Đang hủy tải gói Rust…");self.update();
                }
            },
            ID_UPDATE if RELEASE_PARITY_READY&&self.configured&&!self.update_busy=>{
                if self.update_ready{self.start(Action::UpdateApply);}
                else if unsafe{MessageBoxW(hwnd,wide("Kiểm tra kênh Rust 2.x độc lập? Nếu có bản mới đã ký, Agent sẽ tải, xác minh, dừng nghiệp vụ an toàn và khởi động lại. Bản C# không bị thay đổi.").as_ptr(),
                    wide("Cập nhật Agent Rust").as_ptr(),0x00000134)}==6{
                    if self.tx.as_ref().is_some_and(|tx|tx.send(Action::UpdateCheck).is_ok()){
                        self.repair_ready=false;self.update_busy=true;self.update_canceling=false;self.update_repair=false;self.update_percent=0;text(self.controls.status,"Đang kiểm tra/tải bản Rust mới · không chặn nghiệp vụ.");self.update();
                    }
                }
            },
            ID_USAGE_TAB if self.authenticated&&self.usage_allowed=>{
                self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.history_tab=false;self.lock_tab=false;self.usage_tab=true;
                self.layout(hwnd,false);self.show_usage();
                if !self.usage_cache.get(&self.usage_range).is_some_and(|s|s.fresh(usage_guard::now_ms())){self.request_usage();}
            },
            ID_USAGE_DETAILS if self.usage_allowed&&self.usage_tab=>{self.usage_details=!self.usage_details;if !self.usage_details{self.usage_range=UsageWindow::Day;unsafe{SendMessageW(self.controls.usage_range,0x014e,0,0);}}self.layout(hwnd,false);self.show_usage();},
            ID_USAGE_RANGE if self.usage_allowed&&self.usage_tab&&self.usage_details=>{
                let selected=unsafe{SendMessageW(self.controls.usage_range,0x0147,0,0)};
                if let Some(&range)=UsageWindow::ALL.get(selected as usize){if range!=self.usage_range{self.usage_range=range;self.show_usage();if !self.usage_cache.get(&range).is_some_and(|s|s.fresh(usage_guard::now_ms())){self.request_usage();}}}
            },
            ID_USAGE_EXPORT if self.business_ready()&&self.usage_tab&&self.authenticated&&self.usage_allowed&&!self.usage_busy=>{
                let index=unsafe{SendMessageW(self.controls.usage_export_mode,0x0147,0,0)};
                if let Some(&mode)=supra_agent_core::usage_export::Mode::ALL.get(index as usize){
                    if self.tx.as_ref().is_some_and(|tx|tx.send(Action::UsageExport(mode)).is_ok()){
                        self.usage_busy=true;text(self.controls.usage_status,"Đang tải dữ liệu Usage để xuất ZIP · không chặn Confirm.");self.update();
                    }
                }
            },
            ID_USAGE_REFRESH if self.usage_tab=>self.request_usage(),
            ID_LOCK_TAB if self.authenticated&&!self.lock_rows.is_empty()=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.history_tab=false;self.lock_tab=true;self.layout(hwnd,false);},
            ID_LOCK_UNLOCK if self.business_ready()&&self.authenticated&&self.lock_tab&&!self.lock_busy=>{
                if let Some(v)=self.selected_lock().cloned(){
                    if unsafe{MessageBoxW(hwnd,wide(&format!("Mở khóa Picker {}? Picker có thể tiếp tục xác nhận PickList mà không chờ hết hạn.",v.user)).as_ptr(),wide("Xác nhận mở khóa").as_ptr(),0x00000134)}==6&&v.until>usage_guard::now_ms(){
                        self.start(Action::PickerUnlock(v.key));
                    }
                }
            },
            ID_HISTORY_TAB if self.authenticated=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.history_tab=true;self.layout(hwnd,false);},
            ID_PERFORMANCE_TAB=>{self.performance_tab=true;self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.layout(hwnd,false);},
            ID_OVERVIEW=>{self.performance_tab=false;self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.layout(hwnd,false);},
            ID_WEB_TAB if self.authenticated=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=true;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.layout(hwnd,true);},
            ID_MANUAL_TAB if self.authenticated=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=true;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.layout(hwnd,false);},
            ID_SKU_TAB if self.authenticated=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=true;self.pda_tab=false;self.shift_tab=false;self.layout(hwnd,false);},
            ID_PDA_TAB if self.authenticated=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=true;self.shift_tab=false;self.layout(hwnd,false);},
            ID_SHIFT_TAB if self.authenticated=>{self.usage_tab=false;self.history_tab=false;self.lock_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=true;self.layout(hwnd,false);},
            ID_SHIFT_YES|ID_SHIFT_NO if self.business_ready()&&self.authenticated=>{
                if let Some(boundary)=self.shift.prompt{self.start(Action::Schedule(ScheduleAction::Prompt{extend:id==ID_SHIFT_YES,boundary}));}
            },
            ID_SHIFT_EXTEND if self.business_ready()&&self.authenticated&&self.shift.extend=>self.start(Action::Schedule(ScheduleAction::Extend)),
            ID_SHIFT_EARLY if self.business_ready()&&self.authenticated&&self.shift.early=>self.start(Action::Schedule(ScheduleAction::EarlyStart)),
            ID_SHIFT_CANCEL if self.business_ready()&&self.authenticated&&self.shift.cancel=>{
                if unsafe{MessageBoxW(hwnd,wide("Huỷ tăng ca ngay? App/PDA và Web sẽ chuyển sang trạng thái nghỉ sau khi lệnh được đồng bộ.").as_ptr(),
                    wide("Kết thúc tăng ca").as_ptr(),0x00000134)}==6{self.start(Action::Schedule(ScheduleAction::Cancel));}
            },
            ID_PICKER_KICK if self.business_ready()&&self.authenticated&&!self.kick_busy=>{
                let selected=self.selected_pickers().unwrap_or_default();
                if selected.len()==1&&unsafe{SendMessageW(self.controls.pda_rows,0x1032,0,0)}==1{
                    let target=selected.into_iter().next().unwrap();
                    let question=format!("Kích User {} sẽ thu hồi phiên PDA hiện tại. Tiếp tục?",target.label);
                    if unsafe{MessageBoxW(hwnd,wide(&question).as_ptr(),wide("Xác nhận Kích User · bước 1/2").as_ptr(),0x00000134)}==6&&
                        unsafe{MessageBoxW(hwnd,wide("Xác nhận lần 2: Picker phải đăng nhập lại trước khi gửi PickList mới.").as_ptr(),wide("Xác nhận Kích User · bước 2/2").as_ptr(),0x00000134)}==6{
                        self.start(Action::PickerKick(target));
                    }
                }else{text(self.controls.status,"Chọn một dòng Picker đang có phiên PDA đã xác minh.");}
            },
            ID_PICKER_CALL|ID_PICKER_CHAT if self.business_ready()&&self.authenticated&&!self.kick_busy=>{
                use supra_agent_core::picker_admin::{ContactKind,valid_message};
                let Some(selected)=self.selected_pickers()else{return;};
                let count=unsafe{SendMessageW(self.controls.pda_rows,0x1032,0,0)};
                if count>0&&selected.is_empty(){text(self.controls.status,"Reporter và dòng thông tin chỉ xem, không phải Picker.");return;}
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                if active.is_empty(){text(self.controls.status,"Không có phiên Picker hợp lệ để liên hệ.");return;}
                let selected=supra_agent_core::roster_view::selected_contact_targets(&selected,&active);
                if count>0&&selected.is_empty(){text(self.controls.status,"Phiên Picker đã chọn không còn hợp lệ. Hãy chọn lại.");return;}
                let targets=if selected.is_empty(){
                    if unsafe{MessageBoxW(hwnd,wide(&format!("Chưa chọn Picker. Liên hệ tất cả {} Picker hợp lệ?",active.len())).as_ptr(),wide("Xác nhận phạm vi").as_ptr(),0x124)}!=6{return;}active
                }else{
                    let answer=unsafe{MessageBoxW(hwnd,wide(&format!("Yes: Liên hệ {} Picker đã chọn.\nNo: Liên hệ tất cả {} Picker.\nCancel: Hủy.",selected.len(),active.len())).as_ptr(),wide("Phạm vi liên hệ").as_ptr(),0x223)};
                    match answer{6=>selected,7=>active,_=>return}
                };
                let kind=if id==ID_PICKER_CALL{ContactKind::Call}else{
                    let message=read_text(self.controls.pda_message,200).trim().to_owned();
                    if !valid_message(&message){text(self.controls.status,"Nhập nội dung chat từ 1 đến 200 ký tự.");return;}
                    ContactKind::Chat(message)
                };
                let label=if id==ID_PICKER_CALL{"GỌI VỀ BÀN CV"}else{"GỬI CHAT"};
                if unsafe{MessageBoxW(hwnd,wide(&format!("{label} cho {} Picker? Mỗi Picker nhận một yêu cầu riêng; số ghi Firestore phụ thuộc số người nhận.",targets.len())).as_ptr(),wide("Xác nhận liên hệ").as_ptr(),0x134)}==6{
                    self.start(Action::PickerContact(targets,kind));if id==ID_PICKER_CHAT{text(self.controls.pda_message,"");}
                }
            },
            ID_CALL_RESOLVE if self.business_ready()&&self.authenticated&&!self.kick_busy=>{
                let chosen=self.selected_pickers().unwrap_or_default();
                if chosen.len()!=1||unsafe{SendMessageW(self.controls.pda_rows,0x1032,0,0)}!=1{text(self.controls.status,"Chọn đúng một Picker.");return;}
                let Some(call)=self.own_calls.iter().find(|c|c.user==chosen[0].user).cloned()else{text(self.controls.status,"Không có cuộc gọi còn hiệu lực do Agent này gửi.");return;};
                if unsafe{MessageBoxW(hwnd,wide("Kết thúc đúng cuộc gọi đã chọn? Khóa gọi vẫn giữ đủ 60 giây.").as_ptr(),wide("Xác nhận kết thúc").as_ptr(),0x134)}==6{self.start(Action::CallResolve(call));}
            },
            ID_REMOTE_ISSUE if self.business_ready()&&self.authenticated&&!self.kick_busy=>{
                use supra_agent_core::remote_control::{Target,Action as RemoteAction};
                let Some(target)=self.selected_remote()else{text(self.controls.status,"Chọn đúng một phiên Web hoặc Agent hợp lệ từ lần làm mới danh sách.");return;};
                let action=match &target{
                    Target::Web{..}=>None,
                    Target::Agent{..}=>{
                        if !self.usage_allowed{return;}
                        match unsafe{MessageBoxW(hwnd,wide("Yes: Đăng xuất User Agent đích.\nNo: Tắt Agent đích.\nCancel: Hủy.").as_ptr(),wide("Kích Agent đích").as_ptr(),0x223)}{6=>Some(RemoteAction::Logout),7=>Some(RemoteAction::Exit),_=>return}
                    }
                };
                let proof=SecretText(read_text(self.controls.pda_bulk_proof,1024));text(self.controls.pda_bulk_proof,"");
                if proof.0.is_empty(){text(self.controls.status,"Nhập mật khẩu hoặc mã một lần của Agent.");return;}
                if unsafe{MessageBoxW(hwnd,wide("Xác nhận gửi lệnh tới đúng phiên đã chọn?").as_ptr(),wide("Xác nhận điều khiển phiên").as_ptr(),0x134)}==6{self.start(Action::RemoteIssue(target,action,proof));}
            },
            ID_BULK_PREVIEW if self.business_ready()&&self.authenticated&&self.usage_allowed&&!self.kick_busy=>{
                text(self.controls.pda_bulk_proof,"");
                self.start(Action::BulkPreview);
            },
            ID_CALL_CLOSE if self.business_ready()&&self.authenticated&&!self.kick_busy=>{
                if unsafe{MessageBoxW(hwnd,wide("Kết thúc mọi yêu cầu gọi Picker về bàn CV còn hiệu lực? Không xóa khóa nhập sai PickList.").as_ptr(),wide("Xác nhận kết thúc gọi hàng loạt").as_ptr(),0x00000134)}==6{self.start(Action::CallClose);}
            },
            ID_ROSTER_FILTER_FIRST..=ID_ROSTER_FILTER_LAST if self.authenticated&&self.roster_active()=>{
                let index=(id-ID_ROSTER_FILTER_FIRST) as usize;
                if index!=self.controls.roster_filter.get(){self.controls.roster_filter.set(index);agent_theme::select(if self.pda_tab{self.controls.pda_tab}else{self.controls.overview_tab},self.controls.roster_filters[index]);self.render_roster(hwnd);}
            },
            ID_ROSTER_SEARCH if self.authenticated&&self.roster_active()=>self.render_roster(hwnd),
            ID_ROSTER_GROUP if self.business_ready()&&self.authenticated&&self.roster_active()&&!self.kick_busy=>{
                let Some(selected)=self.selected_pickers()else{return;};
                let count=unsafe{SendMessageW(self.controls.pda_rows,0x1032,0,0)};
                if count>0&&selected.is_empty(){unsafe{MessageBoxW(hwnd,wide("Reporter chỉ xem, không thuộc danh sách liên hệ Picker.").as_ptr(),wide("Liên hệ nhóm").as_ptr(),0x40);}return;}
                let active=supra_agent_core::roster_view::all_picker_targets(&self.roster_rows);
                if active.is_empty(){return;}
                let selected=supra_agent_core::roster_view::selected_contact_targets(&selected,&active);
                if count>0&&selected.is_empty(){return;}
                let targets=if selected.is_empty(){
                    if unsafe{MessageBoxW(hwnd,wide(&format!("Chưa chọn hàng nào. Liên hệ tất cả {} Picker đang có phiên hợp lệ?",active.len())).as_ptr(),wide("Xác nhận phạm vi").as_ptr(),0x124)}!=6{return;}active
                }else{match unsafe{MessageBoxW(hwnd,wide(&format!("Yes: Liên hệ {} Picker đã chọn.\nNo: Liên hệ tất cả {} Picker có phiên hợp lệ.\nCancel: Hủy.",selected.len(),active.len())).as_ptr(),wide("Phạm vi liên hệ nhóm").as_ptr(),0x223)}{6=>selected,7=>active,_=>return}};
                self.prompt_roster(hwnd,ProofKind::RosterChoice,RosterPrompt::ChoiceGroup(targets));
            },
            ID_ROSTER_REFRESH if self.business_ready()&&self.authenticated&&!self.roster_busy=>self.start(Action::RosterRefresh),
            ID_HANDOFF_REFRESH if self.business_ready()&&self.authenticated&&self.handoff_owner=>self.start(Action::HandoffRefresh),
            ID_HANDOFF_SEND if self.business_ready()&&self.authenticated&&self.handoff_owner=>{
                let index=unsafe{SendMessageW(self.controls.handoff_rows,0x0188,0,0)};
                if index>=0{if let Some((id,label))=self.handoff_choices.get(index as usize).cloned(){
                    let prompt=format!("Chuyển PRIMARY sang {}? Máy đích phải reload Web Confirm thật và xác minh lease.",label);
                    if unsafe{MessageBoxW(hwnd,wide(&prompt).as_ptr(),wide("Chuyển Agent chính").as_ptr(),0x00000134)}==6{self.start(Action::HandoffSend(id));}
                }}
            },
            ID_EXIT_MENU if self.authenticated=>{
                let mut bounds=Rect::default();
                let chosen=unsafe{
                    let menu=CreatePopupMenu();if menu.is_null(){0}else{
                        let ok=GetWindowRect(self.controls.exit_menu,&mut bounds)!=0&&AppendMenuW(menu,0,ID_LOGOUT as usize,wide("Đăng xuất User Agent…").as_ptr())!=0&&AppendMenuW(menu,0,ID_EXIT as usize,wide("Tắt Agent…").as_ptr())!=0;
                        let id=if ok{TrackPopupMenu(menu,0x0102,bounds.left,bounds.bottom,0,hwnd,ptr::null())}else{0};DestroyMenu(menu);id
                    }
                }as u16;
                if matches!(chosen,ID_LOGOUT|ID_EXIT){self.command(hwnd,chosen);}
            },
            ID_HANDOFF_NAV if self.business_ready()&&self.authenticated&&self.handoff_owner=>{self.command(hwnd,ID_PDA_TAB);self.command(hwnd,ID_HANDOFF_REFRESH);},
            ID_BACKGROUND if self.tray_available=>hide_presentation(hwnd),
            ID_LOG_OPEN=>{
                if std::env::var_os("LOCALAPPDATA").and_then(|p|LocalPaths::from_local_app_data(&PathBuf::from(p))).is_none_or(|p|windows_logs::open_current(&p.logs).is_err()){
                    text(self.controls.log_status,"Không mở được file Logs Rust.");
                }
            },
            ID_LOG_SEND if self.authenticated&&self.business_ready()&&!self.log_busy=>{
                self.log_busy=self.tx.as_ref().is_some_and(|tx|tx.send(Action::LogSend).is_ok());
                text(self.controls.log_status,if self.log_busy{"Đang đóng gói và gửi Logs…"}else{"Không xếp được yêu cầu gửi Logs."});self.update();
            },
            ID_SUPPORT_LOG if self.authenticated&&self.usage_allowed&&!self.support_busy&&self.business_ready()=>{
                if unsafe{MessageBoxW(hwnd,wide("Yêu cầu toàn bộ log hệ thống Báo hàng và xác nhận đơn từ các phiên đang đăng nhập? Các thiết bị gửi gói chẩn đoán với cùng mã truy vết.").as_ptr(),wide("Xác nhận yêu cầu log hệ thống").as_ptr(),0x00000124)}==6{
                    self.support_busy=self.tx.as_ref().is_some_and(|tx|tx.send(Action::SupportSend).is_ok());
                    text(self.controls.log_status,if self.support_busy{"Đang gửi yêu cầu log hệ thống…"}else{"Không gửi được yêu cầu log hệ thống."});self.update();
                }
            },
            ID_NETWORK_REFRESH if self.business_ready()&&self.authenticated=>self.start(Action::NetworkRefresh),
            ID_NETWORK_CONFIG if self.business_ready()&&self.authenticated&&!self.sku_busy=>self.start(Action::NetworkProfiles),
            ID_NETWORK_TEST if self.business_ready()&&self.authenticated&&!self.sku_busy=>self.start(Action::NetworkTest),
            ID_SKU_REFRESH if self.business_ready()&&self.authenticated&&!self.sku_busy=>self.start(Action::SkuRefresh),
            ID_SKU_RUN if self.business_ready()&&self.authenticated&&self.sku_tab&&self.sku_ready&&!self.sku_busy=>self.prompt_proof(hwnd,ProofKind::Sku),
            ID_MANUAL_SEARCH if self.authenticated&&self.web_open&&self.web_locked=>{
                let raw=read_text(self.controls.manual_query,240);
                if supra_agent_core::confirm_search::manual_terms(&raw).is_none(){text(self.controls.manual_status,"Nhập 3–20 chữ số mỗi từ khóa, tối đa 10 từ khóa.");}
                else{text(self.controls.manual_status,"Đang tìm kiếm…");self.start(Action::ManualSearch(raw));}
            },
            ID_MANUAL_ROWS=>self.update(),
            ID_MANUAL_PREV|ID_MANUAL_NEXT if self.authenticated&&self.web_open&&self.web_locked&&self.manual_active()&&!self.manual_dirty=>{
                let pages=self.manual_rows.len().div_ceil(self.manual_slots.max(1)).max(1);
                let next=if id==ID_MANUAL_PREV{self.manual_page.saturating_sub(1)}else{(self.manual_page+1).min(pages-1)};
                if next!=self.manual_page{self.manual_page=next;self.manual_dirty=true;self.manual_pager();}
            },
            ID_MANUAL_CONFIRM if self.authenticated&&self.web_open&&self.web_locked&&self.manual_active()=>{
                if let Some(selected)=self.manual_selected(){self.start(Action::ManualConfirm(Some(selected)));}
            },
            ID_MANUAL_ALL if self.authenticated&&self.web_open&&self.web_locked&&self.manual_rows.len()>=2=>{
                self.start(Action::ManualConfirm(None));
            },
            ID_STORAGE_OPEN=>{
                if std::env::var_os("LOCALAPPDATA").and_then(|p|LocalPaths::from_local_app_data(&PathBuf::from(p))).is_none_or(|p|supra_agent_core::windows_browser_storage::open_root(&p).is_err()){
                    text(self.controls.status,"Không mở được thư mục dữ liệu Web Agent Rust.");
                }
            },
            ID_STORAGE_MEASURE if RELEASE_PARITY_READY&&self.configured&&!self.storage_measure_busy&&!self.update_busy=>{
                if self.tx.as_ref().is_some_and(|tx|tx.send(Action::StorageMeasure).is_ok()){
                    self.storage_measure_busy=true;text(self.controls.storage_size,"Đang kiểm tra dung lượng…");self.update();
                }
            },
            ID_WEB_REPAIR if RELEASE_PARITY_READY&&self.configured&&self.authenticated&&!self.bundle_ready&&!self.web_open&&!self.update_busy=>{
                if self.repair_ready{self.start(Action::UpdateApply);}
                else if unsafe{MessageBoxW(hwnd,wide("Tải bộ cài Rust đã ký đúng phiên bản hiện tại để khôi phục Web Agent? Dữ liệu profile, phiên và bản C# giữ nguyên; Agent sẽ khởi động lại sau khi xác minh và cài đặt.").as_ptr(),wide("Khôi phục Web Agent").as_ptr(),0x134)}==6{
                    if self.tx.as_ref().is_some_and(|tx|tx.send(Action::WebRepair).is_ok()){
                        self.update_ready=false;self.update_busy=true;self.update_canceling=false;self.update_repair=true;self.update_percent=0;text(self.controls.status,"Đang tải gói khôi phục Web Agent đã ký…");self.update();
                    }
                }
            },
            ID_STORAGE_MOVE if RELEASE_PARITY_READY&&self.authenticated&&!self.sku_busy&&!self.update_busy&&!self.storage_measure_busy&&!self.update_ready&&!self.repair_ready=>{
                use supra_agent_core::windows_browser_storage as storage;
                let Some(paths)=std::env::var_os("LOCALAPPDATA").and_then(|p|LocalPaths::from_local_app_data(&PathBuf::from(p)))else{return;};
                match storage::choose_folder(hwnd as usize){
                    Ok(Some(selected))=>match storage::target_root(&paths,&selected){
                        Ok(target)=>{
                            let message=format!("Agent sẽ tạm dừng nghiệp vụ và đóng Web Agent, kiểm tra dung lượng, sao chép profile/cache và mở lại ở chế độ bảo vệ. Runtime đã ký giữ nguyên.\r\n\r\n{}\r\n\r\nTiếp tục?",target.display());
                            if unsafe{MessageBoxW(hwnd,wide(&message).as_ptr(),wide("Đổi nơi lưu Web Agent Rust").as_ptr(),0x124)}==6{
                                self.start(Action::StorageMove(target));
                            }
                        },
                        Err(_)=>text(self.controls.status,"Thư mục đích không hợp lệ, không trống hoặc không thuộc ổ nội bộ được hỗ trợ.")
                    },
                    Ok(None)=>{},
                    Err(_)=>text(self.controls.status,"Không mở được hộp chọn thư mục.")
                }
            },
            ID_WEB_TOOLS if self.authenticated=>{
                let options=[(ID_WEB_OPEN,self.controls.web_open),(ID_WEB_CHECK,self.controls.web_check),(ID_WEB_STOP,self.controls.web_stop),(ID_WEB_REPAIR,self.controls.repair_button),(ID_STORAGE_OPEN,self.controls.storage_open),(ID_STORAGE_MOVE,self.controls.storage_move),(ID_STORAGE_MEASURE,self.controls.storage_refresh),(ID_WEB_MONITOR,self.controls.web_monitor)];
                let chosen=unsafe{let menu=CreatePopupMenu();let mut rect=Rect::default();if menu.is_null(){0}else{
                    for (id,h) in options{if id==ID_WEB_MONITOR&&self.web_monitor.is_none(){continue;}AppendMenuW(menu,if IsWindowEnabled(h)!=0{0}else{1},id as usize,wide(&read_text(h,256)).as_ptr());}
                    let id=if GetWindowRect(self.controls.web_tools,&mut rect)!=0{TrackPopupMenu(menu,0x0102,rect.left,rect.bottom,0,hwnd,ptr::null())}else{0};DestroyMenu(menu);id
                }} as u16;
                if options.iter().any(|(id,h)|*id==chosen&&unsafe{IsWindowEnabled(*h)!=0}){self.command(hwnd,chosen);}
            },
            ID_WEB_MONITOR if RELEASE_PARITY_READY&&self.authenticated&&self.web_monitor.is_some()=>self.start(Action::ToggleWebMonitor),
            ID_WEB_RESET if RELEASE_PARITY_READY&&self.authenticated&&!self.sku_busy&&!self.update_busy&&!self.storage_measure_busy&&!self.update_ready&&!self.repair_ready=>{
                if unsafe{MessageBoxW(hwnd,wide("Xóa cookie, phiên đăng nhập và cache WMS của Web Agent Rust trên máy này? Dữ liệu Agent, C# và bộ cài giữ nguyên. Agent sẽ tạm dừng, đóng Web và mở phiên mới; cần đăng nhập WMS lại.").as_ptr(),wide("Xác nhận xóa phiên Web").as_ptr(),0x134)}==6{
                    self.prompt_proof(hwnd,ProofKind::ResetWeb);
                }
            },
            ID_WEB_OPEN if self.authenticated&&!self.web_open&&(!RELEASE_PARITY_READY||self.bundle_ready)=>self.start(Action::OpenWeb),
            ID_WEB_CHECK if self.authenticated&&self.web_open=>self.start(Action::CheckWeb),
            ID_WEB_PROTECT if self.authenticated&&self.web_open&&!self.web_locked=>self.start(Action::ProtectWeb),
            ID_WEB_PROTECT|ID_WEB_STOP if self.authenticated&&self.web_open=>{
                self.prompt_proof(hwnd,if id==ID_WEB_PROTECT{ProofKind::UnlockWeb}else{ProofKind::StopWeb});
            },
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
                self.prompt_proof(hwnd,if id==ID_LOGOUT{ProofKind::Logout}else{ProofKind::Exit});
            },
            _=>{},
        }
    }
    fn events(&mut self,hwnd:H){
        self.desktop_reap(hwnd);
        loop{
            let event=self.rx.as_ref().and_then(|rx|rx.try_recv().ok());
            match event{
                Some(Event::Conflict(reply))=>{
                    let yes=unsafe{MessageBoxW(hwnd,wide("Tài khoản đang được Agent khác sử dụng. Nếu tiếp tục, Agent cũ mất quyền xác nhận đơn; Web và App giữ nguyên. Tiếp tục?").as_ptr(),
                        wide("Xác nhận thay thế Agent").as_ptr(),0x00000134)}==6;
                    let _=reply.send(yes);
                },
                Some(Event::WebDomReady(host))=>{if self.web_window.as_ref().is_some_and(|w|w.same_instance(&host)){self.schedule_visual_probe(hwnd);}},
                Some(Event::WebMonitor(value))=>{self.web_monitor=value;self.layout(hwnd,false);self.update();},
                Some(Event::WebOpened(window,select))=>{
                    self.cancel_visual_probe(hwnd);self.bundle_ready=true;self.web_window=Some(window);if select{self.usage_tab=false;self.lock_tab=false;self.history_tab=false;self.web_tab=true;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;}self.web_open=true;self.web_locked=true;
                    self.layout(hwnd,true);self.update();
                },
                Some(Event::StorageMeasureBusy)=>{self.storage_measure_busy=true;text(self.controls.storage_size,"Đang kiểm tra dung lượng…");self.update();},
                Some(Event::StorageMeasured(value,ready))=>{
                    self.storage_measure_busy=false;self.bundle_ready=ready;
                    text(self.controls.storage_size,value.as_deref().unwrap_or("Dung lượng Web Agent: chưa đọc được"));
                    self.update();
                },
                Some(Event::UpdateProgress(percent,repair))=>{
                    if !self.update_canceling{
                        self.update_busy=true;self.update_repair=repair;self.update_percent=percent;
                        self.update_ready=false;self.repair_ready=false;
                        text(self.controls.status,&format!("{} · {}%",if repair{"Đang tải gói Web Agent đã ký"}else{"Đang tải bản Rust đã ký"},percent));self.update();
                    }
                },
                Some(Event::UpdateStatus(message))=>{
                    self.update_busy=false;self.update_canceling=false;self.update_percent=0;self.update_ready=false;self.repair_ready=false;
                    self.bundle_ready=std::env::var_os("LOCALAPPDATA").map(PathBuf::from).is_some_and(|b|supra_agent_core::distribution::web_bundle_available(&b));
                    text(self.controls.update_button,"Cập nhật Agent");text(self.controls.status,message);self.update();
                },
                Some(Event::UpdateReady(version,repair,notes,auto_apply))=>{
                    if self.update_canceling{continue;}
                    self.update_busy=false;self.update_percent=100;self.update_ready=!repair;self.repair_ready=repair;
                    let mut message=if repair{format!("Đã tải và xác minh gói khôi phục Web Agent Rust {version}.")}else{format!("Đã tải và xác minh Rust {version}.")};
                    if !notes.is_empty(){message.push_str(" Nội dung: ");message.push_str(&notes);}
                    text(self.controls.status,&message);self.update();
                    if auto_apply&&!self.busy&&(!repair||self.authenticated){
                        // Notes are from the verified signed statement only.
                        // Give the operator a chance to read the bounded text.
                        if notes.is_empty()||unsafe{MessageBoxW(hwnd,wide(&message).as_ptr(),wide("Bản Rust đã xác minh · Cài đặt?").as_ptr(),0x134)}==6{self.start(Action::UpdateApply);}
                    }
                },
                Some(Event::UpdateApplied{close,web_open,status})=>{
                    self.busy=false;self.ui_busy.store(false,Ordering::Release);self.update_busy=false;self.update_canceling=false;
                    self.web_open=web_open;if !web_open{self.web_window=None;self.web_locked=true;}
                    if close{self.update_ready=false;self.repair_ready=false;}
                    text(self.controls.status,status);self.layout(hwnd,false);self.update();
                    if close{unsafe{DestroyWindow(hwnd);}return;}
                },
                Some(Event::UsageExportResult(path,message))=>{self.usage_busy=false;if self.authenticated&&self.usage_allowed{let msg=path.map_or_else(||message.to_owned(),|p|format!("{message}\n{p}"));text(self.controls.usage_status,&msg);unsafe{MessageBoxW(hwnd,wide(&msg).as_ptr(),wide("SUPRA Usage").as_ptr(),0x40);}}self.update();},
                Some(Event::UsageBusy(busy))=>{self.usage_busy=busy;self.update();},
                Some(Event::UsageRestored(snapshots))=>{
                    if self.usage_allowed&&self.authenticated{
                        for (range,snapshot) in snapshots{
                            if self.usage_cache.get(&range).is_none_or(|old|old.received_ms<=snapshot.received_ms){
                                self.usage_cache.insert(range,snapshot);
                            }
                        }
                        if self.usage_tab{self.show_usage();}
                    }
                    self.update();
                },
                Some(Event::UsageResult(range,result,message))=>{
                    self.usage_busy=false;
                    if self.usage_allowed&&self.authenticated{
                        if let Some(snapshot)=result{let changed=self.usage_cache.get(&range)!=Some(&snapshot);self.usage_cache.insert(range,snapshot);if self.usage_tab&&(range==self.usage_range||range==UsageWindow::Day||range==UsageWindow::Cycle){if changed{self.show_usage();}else if range==self.usage_range{text(self.controls.usage_status,"Đã kiểm tra · số liệu nguồn chưa thay đổi.");}}}
                        else if self.usage_tab&&range==self.usage_range{text(self.controls.usage_status,message);}
                    }
                    self.update();
                },
                Some(Event::BusinessStatus(status))=>{text(self.controls.runtime,status);},
                Some(Event::LogStatus(status,busy))=>{if self.authenticated{self.log_busy=busy;text(self.controls.log_status,status);self.update();}},
                Some(Event::Schedule(view))=>{
                    let prompt=view.prompt;
                    self.shift=view;text(self.controls.shift_status,&self.shift.status);
                    if prompt.is_some()&&self.last_shift_prompt!=prompt{
                        self.last_shift_prompt=prompt;self.usage_tab=false;self.lock_tab=false;self.history_tab=false;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=true;
                        self.restore_from_tray(hwnd);
                    }
                    self.update();
                },
                Some(Event::VpsNotice(notice))=>{
                    match notice{
                        Some(n) if self.authenticated&&self.business_ready()=>{
                            if self.last_consent_id.as_deref()!=Some(n.request_id.as_str()){
                                if let Some(tx)=self.tx.clone(){
                                    let id=n.request_id.clone();
                                    if show_consent(hwnd,n,tx).is_ok(){self.last_consent_id=Some(id);}
                                }
                            }
                        },
                        _=>close_consent(),
                    }
                },
                Some(Event::VpsResult(id,terminal,message))=>consent_result(&id,terminal,message),
                Some(Event::NetworkStatus(status,busy))=>{self.network_busy=busy;text(self.controls.network,status);self.update();},
                Some(Event::NetworkProfiles(saved,p))=>{if self.authenticated&&!self.sku_busy{if let Some(tx)=self.tx.clone(){let _=show_network_editor(hwnd,saved,p,tx);}}},
                Some(Event::NetworkSaved(id,saved))=>{if self.authenticated{network_save_result(id,saved);}},
                Some(Event::NetworkPermission(reply))=>{if self.authenticated&&self.sku_busy{let _=show_sku_prompt(hwnd,"Mạng hiện tại không kết nối được hệ thống cập nhật SKU. Chuyển sang Wi-Fi Internet đã được cho phép. Bỏ qua: thử lại sau 15 phút. Sau 60 giây chỉ chuyển khi còn đủ quyền và không có nghiệp vụ đang xử lý.",reply,true);}else{let _=reply.send(false);}},
                Some(Event::RosterBusy(busy))=>{if self.roster_busy!=busy{self.roster_busy=busy;text(self.controls.pda_refresh,if busy{"Đang tải…"}else{"Làm mới danh sách"});self.update();}},
                Some(Event::OwnCalls(calls))=>{self.own_calls=calls;self.render_roster(hwnd);self.update();},
                Some(Event::BulkPreview(n))=>{
                    text(self.controls.pda_bulk_proof,"");
                    if self.authenticated&&self.usage_allowed&&self.roster_active()&&!self.busy&&!proof_open(){
                        if n==0{text(self.controls.status,"Không có Picker Android đang đăng nhập.");unsafe{MessageBoxW(hwnd,wide("Hiện không có Picker Android đang đăng nhập để thu hồi.").as_ptr(),wide("Kích toàn bộ user").as_ptr(),0x40);}}
                        else if unsafe{MessageBoxW(hwnd,wide(&format!("Thu hồi toàn bộ {n} phiên Picker Android đang đăng nhập trên hệ thống? Tất cả phải đăng nhập lại. Không giới hạn theo dòng chọn.")).as_ptr(),wide("Cảnh báo · Kích toàn bộ User").as_ptr(),0x134)}==6{self.prompt_proof(hwnd,ProofKind::Bulk(n));}
                        else{text(self.controls.status,"Đã hủy Kích tất cả; không có thay đổi.");}
                    }
                },
                Some(Event::RosterNotice(message))=>self.notify_roster(hwnd,message),
                Some(Event::CallCloseResult(message))=>{self.notify_roster(hwnd,message);text(self.controls.pda_bulk_proof,"");},
                Some(Event::PickerKickBusy(busy))=>{self.kick_busy=busy;text(self.controls.pda_kick,if busy{"Đang xử lý…"}else{"Kích User"});self.update();},
                Some(Event::Observation(rows))=>{
                    if self.authenticated{
                        self.roster_rows=rows;self.render_roster(hwnd);
                        // Overview shares the existing fleet read model, no new queries.
                        let fleet=self.roster_rows.iter().filter_map(|r|r.3.as_ref()?.fleet.clone()).collect::<Vec<_>>();
                        let previous=unsafe{SendMessageW(self.controls.overview_fleet,0x1004,0,0)};
                        if !render_report(self.controls.overview_fleet,&fleet){unsafe{SendMessageW(self.controls.overview_fleet,0x1009,0,0);}}
                        if previous!=unsafe{SendMessageW(self.controls.overview_fleet,0x1004,0,0)}&&self.desktop_visible()&&!self.performance_tab{self.layout(hwnd,false);}
                    }
                },
                Some(Event::HandoffChoices(rows))=>{
                    unsafe{SendMessageW(self.controls.handoff_rows,0x0184,0,0);}
                    for (_,label) in &rows{let line=wide(label);unsafe{SendMessageW(self.controls.handoff_rows,0x0180,0,line.as_ptr() as isize);}}
                    self.handoff_choices=rows;self.update();
                },
                Some(Event::HandoffStatus(message))=>text(self.controls.status,message),
                Some(Event::SkuBusy(busy))=>{self.sku_busy=busy;if !busy{close_sku_approval(false);text(self.controls.sku_progress,"");}self.update();},
                Some(Event::SkuReady(ready,primary,web))=>{
                    self.sku_ready=ready;
                    text(self.controls.sku_context,&format!("{} · WMS: {} · {}",if primary{"PRIMARY"}else{"Không phải PRIMARY / chưa xác minh"},if web{"Web Agent sẵn sàng"}else{"Chưa sẵn sàng"},if ready{"Có thể cập nhật SKU"}else{"Chưa đủ điều kiện cập nhật"}));
                    self.update();
                },
                Some(Event::SkuProgress(message))=>{if self.authenticated{text(self.controls.sku_progress,message);}},
                Some(Event::SkuRows(view))=>{
                    if self.authenticated{
                        text(self.controls.sku_summary,&view.summary.join("\r\n"));
                        if !render_report(self.controls.sku_rows,&view.rows)||!render_report(self.controls.sku_manual_grid,&view.manual){unsafe{SendMessageW(self.controls.sku_rows,0x1009,0,0);SendMessageW(self.controls.sku_manual_grid,0x1009,0,0);}text(self.controls.sku_summary,"Chưa hiển thị đủ trạng thái SKU; không suy diễn DONE.");}
                    }
                },
                Some(Event::SkuApproval(message,reply))=>{
                    if self.authenticated&&self.sku_busy{let _=show_sku_approval(hwnd,&message,reply);}
                    else{let _=reply.send(false);}
                },
                Some(Event::PickerLocks(mut rows,busy))=>{
                    if self.authenticated{
                        let selected=self.selected_lock().map(|r|r.key.clone());
                        let now=usage_guard::now_ms();
                        rows.retain(|v|supra_agent_core::rate_wire::lock_grid_cells(v,now).is_some());
                        let changed_presence=self.lock_rows.is_empty()!=rows.is_empty();
                        self.lock_rows=rows;self.lock_busy=busy;
                        let values:Vec<[String;4]>=self.lock_rows.iter().filter_map(|v|supra_agent_core::rate_wire::lock_grid_cells(v,now)).collect();
                        if !render_report(self.controls.lock_grid,&values){self.lock_rows.clear();unsafe{SendMessageW(self.controls.lock_grid,0x1009,0,0);}}
                        if let Some(index)=selected.and_then(|k|self.lock_rows.iter().position(|r|r.key==k)){
                            let mut item:ListItem=unsafe{std::mem::zeroed()};item.state=3;item.state_mask=3;
                            unsafe{SendMessageW(self.controls.lock_grid,0x102b,index,&item as *const _ as isize);}
                        }
                        text(self.controls.lock_tab,&format!("Mở khóa Picker ({})",self.lock_rows.len()));
                        text(self.controls.lock_status,&format!("{} Picker đang bị khóa",self.lock_rows.len()));
                        if self.lock_rows.is_empty(){self.lock_tab=false;}
                        if changed_presence||self.lock_rows.is_empty(){self.layout(hwnd,false);}
                        self.update();
                    }
                },
                Some(Event::History(view))=>{
                    if self.authenticated{
                        self.history_dirty=if self.history_tab{
                            let grid=self.controls.history_grid;let status=self.controls.history_status;
                            !(if self.history_dirty{render_history(grid,status,&view)}else{update_history(grid,status,&self.history_view,&view)})
                        }else{true};
                        self.history_view=view;
                    }
                },
                Some(Event::SupportResult(trace,status))=>{
                    self.support_busy=false;
                    if self.authenticated&&self.usage_allowed{
                        text(self.controls.status,status);text(self.controls.log_status,status);self.update();
                        if let Some(trace)=trace{
                            let msg=format!("Máy chủ đã tiếp nhận yêu cầu log.\r\nMã truy vết: {trace}\r\nĐã tiếp nhận không đồng nghĩa tất cả thiết bị đã gửi thành công.");
                            unsafe{MessageBoxW(hwnd,wide(&msg).as_ptr(),wide("Yêu cầu log hệ thống").as_ptr(),0x40);}
                        }
                    }
                },
                Some(Event::BusinessRevoked{web_open,cleaned})=>{
                    cancel_proof();
                    self.clear_roster_notices(hwnd);self.clear_usage();close_consent();close_sku_approval(false);close_network_editor();self.lock_tab=false;self.lock_rows.clear();self.lock_busy=false;unsafe{SendMessageW(self.controls.lock_grid,0x1009,0,0);}self.history_tab=false;self.history_view=Default::default();self.history_dirty=true;unsafe{SendMessageW(self.controls.history_grid,0x1009,0,0);}self.last_consent_id=None;
                    self.authenticated=false;self.web_monitor=None;self.support_busy=false;self.handoff_owner=false;self.handoff_choices.clear();unsafe{SendMessageW(self.controls.handoff_rows,0x0184,0,0);}
                    self.web_open=web_open;self.web_locked=true;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.log_busy=false;text(self.controls.log_status,"Logs · nhật ký đã khử thông tin nhạy cảm.");self.sku_ready=false;self.sku_busy=false;text(self.controls.sku_context,"Chưa xác minh vai trò Agent và Web Agent.");text(self.controls.sku_progress,"");text(self.controls.sku_summary,"Chưa có trạng thái SKU.");
                    self.shift=Default::default();self.last_shift_prompt=None;text(self.controls.shift_status,&self.shift.status);self.network_busy=false;self.roster_busy=false;self.kick_busy=false;text(self.controls.pda_message,"");text(self.controls.pda_bulk_proof,"");self.own_calls.clear();self.clear_roster_rows();text(self.controls.pda_kick,"Kích User");text(self.controls.pda_refresh,"Làm mới danh sách");text(self.controls.network,"Mạng: Chưa xác định");
                    unsafe{SendMessageW(self.controls.sku_rows,0x1009,0,0);SendMessageW(self.controls.sku_manual_grid,0x1009,0,0);SendMessageW(self.controls.pda_rows,0x1009,0,0);}
                    if !web_open{self.web_window=None;}
                    self.clear_manual_rows();
                    text(self.controls.status,if cleaned{"Phiên Agent đã bị thay thế; vui lòng đăng nhập lại."}
                        else{"Phiên mất quyền; chưa xác minh dọn dẹp cục bộ."});
                    self.layout(hwnd,false);self.update();
                },
                Some(Event::ManualRows(rows))=>{
                    if self.manual_rows!=rows{
                        let same_codes=self.manual_rows.len()==rows.len()&&self.manual_rows.iter().zip(&rows).all(|(a,b)|a.0==b.0);
                        if !same_codes{self.manual_page=0;}
                        self.manual_rows=rows;self.manual_dirty=true;
                        self.layout(hwnd,false);
                    }
                },
                Some(Event::Finished{authenticated,user,status,close,web_open,web_locked})=>{
                    self.busy=false;self.ui_busy.store(false,Ordering::Release);self.authenticated=authenticated;self.web_open=web_open;self.web_locked=web_locked;
                    if !web_open{self.web_window=None;}
                    if !authenticated{cancel_proof();self.clear_manual_rows();self.clear_roster_notices(hwnd);self.web_monitor=None;close_consent();close_sku_approval(false);close_network_editor();self.lock_tab=false;self.lock_rows.clear();self.lock_busy=false;unsafe{SendMessageW(self.controls.lock_grid,0x1009,0,0);}self.history_tab=false;self.history_view=Default::default();self.history_dirty=true;unsafe{SendMessageW(self.controls.history_grid,0x1009,0,0);}self.last_consent_id=None;self.web_tab=false;self.manual_tab=false;self.sku_tab=false;self.pda_tab=false;self.shift_tab=false;self.log_busy=false;text(self.controls.log_status,"Logs · nhật ký đã khử thông tin nhạy cảm.");self.sku_ready=false;self.sku_busy=false;text(self.controls.sku_context,"Chưa xác minh vai trò Agent và Web Agent.");text(self.controls.sku_progress,"");text(self.controls.sku_summary,"Chưa có trạng thái SKU.");self.shift=Default::default();self.last_shift_prompt=None;text(self.controls.shift_status,&self.shift.status);self.network_busy=false;self.roster_busy=false;self.kick_busy=false;text(self.controls.pda_message,"");text(self.controls.pda_bulk_proof,"");self.own_calls.clear();self.clear_roster_rows();text(self.controls.pda_kick,"Kích User");text(self.controls.pda_refresh,"Làm mới danh sách");text(self.controls.network,"Mạng: Chưa xác định");unsafe{SendMessageW(self.controls.sku_rows,0x1009,0,0);SendMessageW(self.controls.sku_manual_grid,0x1009,0,0);SendMessageW(self.controls.pda_rows,0x1009,0,0);}}
                    let usage_allowed=authenticated&&user.as_ref().is_some_and(|u|auth::privileged_login(u).is_some());
                    if !usage_allowed{self.clear_usage();self.support_busy=false;}else{self.usage_allowed=true;}
                    self.handoff_owner=authenticated&&user.as_ref().is_some_and(|u|u.eq_ignore_ascii_case("admin")||u.eq_ignore_ascii_case("tamnv2"));
                    if !authenticated{self.handoff_choices.clear();unsafe{SendMessageW(self.controls.handoff_rows,0x0184,0,0);}}
                    if let Some(user)=user{text(self.controls.user,&user);}
                    text(self.controls.status,status);if self.manual_active(){text(self.controls.manual_status,status);}self.layout(hwnd,false);self.update();
                    if close{unsafe{DestroyWindow(hwnd);}return;}
                },
                None=>return,
            }
        }
    }
}
thread_local!{
    static STATE:RefCell<Option<State>>=const{RefCell::new(None)};
    // Native modal/control calls may re-enter WndProc while State is lent out.
    // Preserve the worker notification, without polling or re-posting in a loop.
    static DEFERRED_WORKER:Cell<bool>=const{Cell::new(false)};
}
unsafe extern "system" fn wndproc(hwnd:H,msg:u32,w:usize,l:isize)->isize{
    if let Some(result)=agent_theme::message(hwnd,msg,w,l,true){return result;}
    if msg==WM_NOTIFY&&l!=0{
        let header=&*(l as *const LockNotifyHeader);
        if header.code == -2 && STATE.with(|slot|slot.borrow().as_ref().is_some_and(|s|s.controls.manual_rows==header.source)){
            let click=&*(l as *const ItemActivate);
            let state=STATE.with(|slot|slot.borrow_mut().take());
            if let Some(mut state)=state{
                state.activate_manual_cell(click.item,click.subitem);
                STATE.with(|slot|*slot.borrow_mut()=Some(state));
                if DEFERRED_WORKER.with(|v|v.replace(false)){PostMessageW(hwnd,WM_WORKER,0,0);}
            }
            return 0;
        }
        if matches!(header.code,-2|-3)&&STATE.with(|slot|slot.borrow().as_ref().is_some_and(|s|s.controls.pda_rows==header.source)){
            let click=&*(l as *const ItemActivate);
            let state=STATE.with(|slot|slot.borrow_mut().take());
            if let Some(mut state)=state{
                state.activate_roster_cell(hwnd,click.item,click.subitem,header.code == -3);
                STATE.with(|slot|*slot.borrow_mut()=Some(state));
                if DEFERRED_WORKER.with(|v|v.replace(false)){PostMessageW(hwnd,WM_WORKER,0,0);}
            }
            return 0;
        }
        // LVN_ITEMCHANGED: enable only the exact selected, still-live row.
        // Other controls and custom-draw notifications are not intercepted.
        let lock_changed=header.code == -101&&STATE.with(|slot|slot.borrow().as_ref().is_some_and(|s|s.controls.lock_grid==header.source));
        if lock_changed{
            let state=STATE.with(|slot|slot.borrow_mut().take());
            if let Some(state)=state{
                state.update_lock_button();
                STATE.with(|slot|*slot.borrow_mut()=Some(state));
                if DEFERRED_WORKER.with(|v|v.replace(false)){PostMessageW(hwnd,WM_WORKER,0,0);}
            }
            return 0;
        }
    }
    let recreated=STATE.with(|slot|slot.borrow().as_ref().is_some_and(|s|s.tray_recreated!=0&&s.tray_recreated==msg));
    if recreated{
        let state=STATE.with(|slot|slot.borrow_mut().take());
        if let Some(mut state)=state{
            state.tray_available=tray_add(hwnd);
            if !state.tray_available&&IsWindowVisible(hwnd)==0{state.restore_from_tray(hwnd);}
            STATE.with(|slot|*slot.borrow_mut()=Some(state));
            if DEFERRED_WORKER.with(|v|v.replace(false)){PostMessageW(hwnd,WM_WORKER,0,0);}
            return 0;
        }
    }
    if msg==WM_SHOWWINDOW{agent_theme::visible(hwnd,w!=0);}
    if msg==WM_TIMER&&w==agent_theme::TIMER{agent_theme::refresh(hwnd);return 0;}
    // Only intercept the minimize command that actually uses the tray.
    // SC_CLOSE/maximize/resize must reach DefWindowProc with State still
    // available: it can synchronously dispatch WM_CLOSE or WM_SIZE.
    if msg==WM_SYSCOMMAND{
        let hide=(w&0xfff0)==SC_MINIMIZE&&STATE.with(|slot|slot.borrow().as_ref().is_some_and(|s|s.tray_available&&!s.busy));
        if hide{hide_presentation(hwnd);return 0;}
        return DefWindowProcW(hwnd,msg,w,l);
    }
    match msg{
        0x0011=>{return 1;}, // WM_QUERYENDSESSION: Windows may end the session.
        0x0016=>{if w!=0{DestroyWindow(hwnd);}return 0;}, // WM_ENDSESSION; canceled shutdown leaves Agent alive.
        WM_DESTROY=>{cancel_proof();KillTimer(hwnd,agent_theme::TIMER);KillTimer(hwnd,DESKTOP_TIMER);KillTimer(hwnd,ROSTER_NOTICE_TIMER);KillTimer(hwnd,VISUAL_PROBE_TIMER);close_consent();close_sku_approval(false);close_network_editor();tray_remove(hwnd);PostQuitMessage(0);return 0;},
        WM_GETMINMAXINFO if l!=0=>{
            let dpi=GetDpiForWindow(hwnd).max(96) as i32;
            let min=&mut *(l as *mut MinMax);
            let mut x=900*dpi/96;let mut y=560*dpi/96;
            if let Some(info)=monitor_work_area(hwnd){
                let w=(info.work.right-info.work.left).max(1);let h=(info.work.bottom-info.work.top).max(1);
                min.max_pos=Point{x:info.work.left-info.monitor.left,y:info.work.top-info.monitor.top};
                min.max_size=Point{x:w,y:h};min.max_track=Point{x:w,y:h};
                x=x.min(w);y=y.min(h);
            }
            min.min_track=Point{x,y};return 0;
        },
        WM_COMMAND|WM_HSCROLL|WM_SIZE|WM_CLOSE|WM_WORKER|WM_TRAY|WM_SHOWWINDOW|WM_TIMER=>{
            // Win32 can send nested messages during modal or control updates.
            // Do not hold a RefCell borrow across any native window calls.
            let state=STATE.with(|slot|slot.borrow_mut().take());
            if let Some(mut state)=state{
                match msg{
                    WM_COMMAND if (w&0xffff) as u16==ID_DESKTOP_INTERVAL=>state.desktop_sync(hwnd,IsWindowVisible(hwnd)!=0),
                    WM_COMMAND=>state.command(hwnd,(w&0xffff) as u16),
                    WM_HSCROLL if l as H==state.controls.roster_toolbar=>{
                        if state.authenticated&&state.roster_active(){state.controls.scroll_roster_toolbar((w&0xffff)as u16);state.layout(hwnd,false);}
                    },
                    WM_HSCROLL if l as H==state.controls.theme_track=>{
                        let value=SendMessageW(state.controls.theme_track,0x400,0,0);
                        if !proof_open()&&value!=agent_theme::choice().index() as isize{
                            if let Some(id)=[ID_THEME_LIGHT,ID_THEME_AUTO,ID_THEME_DARK].get(value as usize){state.command(hwnd,*id);}
                        }
                        SendMessageW(state.controls.theme_track,0x405,1,agent_theme::choice().index() as isize);
                    },
                    WM_SHOWWINDOW=>{state.desktop_sync(hwnd,w!=0);if w==0{state.cancel_visual_probe(hwnd);}},
                    WM_TIMER if w==VISUAL_PROBE_TIMER=>state.run_visual_probe(hwnd),
                    WM_TIMER if w==ROSTER_NOTICE_TIMER=>state.expire_roster_notices(hwnd),
                    WM_TIMER if w==DESKTOP_TIMER&&state.desktop_active=>{if IsWindowVisible(hwnd)!=0&&IsIconic(hwnd)==0&&state.desktop_visible()&&state.controls.desktop_panel.get(){state.desktop_sample(hwnd);}else{state.desktop_sync(hwnd,false);}},
                    WM_SIZE=>state.layout(hwnd,false),
                    WM_CLOSE=>state.command(hwnd,ID_EXIT),
                    WM_WORKER=>{state.events(hwnd);if IsWindow(hwnd)!=0{state.accept_proof(hwnd);}},
                    WM_TRAY=>state.tray_event(hwnd,l),
                    _=>{},
                }
                STATE.with(|slot|*slot.borrow_mut()=Some(state));
                if DEFERRED_WORKER.with(|v|v.replace(false)){PostMessageW(hwnd,WM_WORKER,0,0);}
                return 0;
            }
            // During modal confirmation do not let a re-entrant close bypass proof.
            if msg==WM_WORKER{DEFERRED_WORKER.with(|v|v.set(true));return 0;}
            if msg==WM_CLOSE||msg==WM_COMMAND||msg==WM_TRAY{return 0;}
        },
        _=>{},
    }
    DefWindowProcW(hwnd,msg,w,l)
}
fn create_window()->io::Result<(H,Controls)>{
    unsafe{SetProcessDPIAware();}
    let instance=unsafe{GetModuleHandleW(ptr::null())};
    let name=wide("SupraInventoryRustV2AgentMain");
    let icon=agent_icon();if icon.is_null(){return Err(io::Error::other("AGENT_ICON_RESOURCE_MISSING"));}
    let class=WndClass{style:3,proc:Some(wndproc),cls_extra:0,wnd_extra:0,instance,
        icon,cursor:unsafe{LoadCursorW(ptr::null_mut(),32512usize as *const u16)},
        background:6usize as H,menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{return Err(io::Error::last_os_error());}
    register_proof(instance)?;register_consent(instance)?;register_sku_approval(instance)?;register_network_editor(instance)?;register_roster_toolbar(instance)?;desktop_chart::register(instance)?;agent_usage_cards::register(instance)?;
    let hwnd=unsafe{CreateWindowExW(0,name.as_ptr(),wide(concat!("Agent Auto Confirm Pick Pack v",env!("CARGO_PKG_VERSION"))).as_ptr(),
        WS_AGENT_MAIN,i32::MIN,i32::MIN,1120,790,ptr::null_mut(),ptr::null_mut(),instance,ptr::null_mut())};
    if hwnd.is_null(){return Err(io::Error::last_os_error());}
    match Controls::create(hwnd,instance){
        Ok(c)=>{c.layout(hwnd,false,false,false,false,false,false,false,false,false,false,false,false,0,false);agent_theme::apply_window(hwnd);Ok((hwnd,c))},
        Err(e)=>{unsafe{DestroyWindow(hwnd);}Err(e)},
    }
}
// Exercise actual UI dispatch and admission independently of release parity.
// No worker is created; the only destination is this function's local channel.
// This is command-routing evidence, not an operational or mixed-fleet receipt.
fn isolated_business_ui_smoke(state:&mut State,hwnd:H)->bool{
    let (tx,rx)=mpsc::channel();
    state.tx=Some(tx);state.configured=true;state.authenticated=true;
    state.usage_allowed=true;state.handoff_owner=true;state.shift.extend=true;
    let mut ok=true;
    if !RELEASE_PARITY_READY{
        state.command(hwnd,ID_NETWORK_REFRESH);
        ok&=!state.busy&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    }
    state.admission=UiAdmission::IsolatedSmoke;state.update();
    state.command(hwnd,ID_NETWORK_REFRESH);
    ok&=state.busy&&matches!(rx.try_recv(),Ok(Action::NetworkRefresh));
    state.command(hwnd,ID_NETWORK_REFRESH);
    ok&=matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    for (id,expected) in [(ID_SKU_REFRESH,0),(ID_SHIFT_EXTEND,1),(ID_HANDOFF_REFRESH,2),(ID_NETWORK_CONFIG,3),(ID_NETWORK_TEST,4),(ID_ROSTER_REFRESH,5)]{
        state.busy=false;state.ui_busy.store(false,Ordering::Release);
        state.command(hwnd,id);
        ok&=state.busy&&matches!((expected,rx.try_recv()),
            (0,Ok(Action::SkuRefresh))|(1,Ok(Action::Schedule(ScheduleAction::Extend)))|(2,Ok(Action::HandoffRefresh))|
            (3,Ok(Action::NetworkProfiles))|(4,Ok(Action::NetworkTest))|(5,Ok(Action::RosterRefresh)));
    }
    state.busy=false;state.ui_busy.store(false,Ordering::Release);
    // Actual editor dispatch; never call the provider or save fixture profiles.
    let sample=windows_network::Profiles{internet:vec!["Fixture Internet".into()],office:vec!["Fixture Office".into()]};
    ok&=show_network_editor(hwnd,vec!["Fixture Internet".into(),"Fixture Office".into()],sample,state.tx.as_ref().unwrap().clone()).is_ok();
    if let Some(editor)=NETWORK_EDITOR.with(|s|s.borrow().as_ref().map(|p|p.hwnd)){
        unsafe{SendMessageW(editor,WM_COMMAND,191,0);SendMessageW(editor,WM_COMMAND,191,0);}
        if let Ok(Action::NetworkSave(p,first))=rx.try_recv(){
            ok&=p.internet==vec!["Fixture Internet".to_owned()]&&p.office==vec!["Fixture Office".to_owned()];
            ok&=matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
            network_save_result(first,false);
            ok&=NETWORK_EDITOR.with(|s|s.borrow().as_ref().is_some_and(|p|p.saving.is_none()&&unsafe{IsWindowEnabled(p.save)!=0}));
            unsafe{SendMessageW(editor,WM_COMMAND,191,0);}
            if let Ok(Action::NetworkSave(_,second))=rx.try_recv(){
                ok&=first!=second;network_save_result(first,true);
                ok&=NETWORK_EDITOR.with(|s|s.borrow().as_ref().is_some_and(|p|p.saving==Some(second)));
                network_save_result(second,true);
                ok&=NETWORK_EDITOR.with(|s|s.borrow().is_none());
            }else{ok=false;}
        }else{ok=false;}
    }else{ok=false;}
    close_network_editor();
    state.usage_tab=true;
    state.command(hwnd,ID_USAGE_REFRESH);
    ok&=state.usage_busy&&matches!(rx.try_recv(),Ok(Action::UsageFetch(UsageWindow::Day)));
    state.command(hwnd,ID_USAGE_REFRESH);
    ok&=matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    state.usage_busy=false;state.command(hwnd,ID_USAGE_EXPORT);ok&=state.usage_busy&&matches!(rx.try_recv(),Ok(Action::UsageExport(supra_agent_core::usage_export::Mode::Today)));
    state.usage_busy=false;
    // Actual tab routing must not leave history/usage/locks overlaid.
    state.command(hwnd,ID_HISTORY_TAB);ok&=state.history_tab&&!state.usage_tab&&!state.lock_tab;
    state.command(hwnd,ID_SKU_TAB);ok&=state.sku_tab&&!state.history_tab&&!state.usage_tab&&!state.lock_tab;
    let scheduled_header=unsafe{SendMessageW(state.controls.sku_rows,0x101f,0,0)}as H;
    let manual_header=unsafe{SendMessageW(state.controls.sku_manual_grid,0x101f,0,0)}as H;
    ok&=!scheduled_header.is_null()&&!manual_header.is_null()&&unsafe{SendMessageW(scheduled_header,0x1200,0,0)==6&&SendMessageW(manual_header,0x1200,0,0)==5};
    state.command(hwnd,ID_PERFORMANCE_TAB);ok&=state.performance_tab&&state.desktop_visible()&&desktop_chart::detail_active()&&read_text(state.controls.desktop_title,128)=="HIỆU NĂNG DESKTOP · 60 MẪU GẦN NHẤT";
    state.command(hwnd,ID_SKU_TAB);ok&=!state.performance_tab&&!desktop_chart::detail_active();
    state.command(hwnd,ID_OVERVIEW);ok&=state.desktop_visible()&&!state.performance_tab;
    // E140: actual report-grid selection and local expiry, no live mutation.
    let until=usage_guard::now_ms().saturating_add(60_000);
    state.lock_rows=vec![supra_agent_core::rate_wire::LockView{key:"fixture".into(),user:"Fixture".into(),level:1,until}];
    state.command(hwnd,ID_LOCK_TAB);
    ok&=state.lock_tab&&render_report(state.controls.lock_grid,&[supra_agent_core::rate_wire::lock_grid_cells(&state.lock_rows[0],until-60_000).unwrap()]);
    state.update_lock_button();ok&=unsafe{IsWindowEnabled(state.controls.lock_unlock)==0};
    let mut item:ListItem=unsafe{std::mem::zeroed()};item.state=3;item.state_mask=3;
    unsafe{SendMessageW(state.controls.lock_grid,0x102b,0,&item as *const _ as isize);}
    state.update_lock_button();ok&=state.selected_lock().is_some()&&unsafe{IsWindowEnabled(state.controls.lock_unlock)!=0};
    state.lock_busy=true;state.update_lock_button();ok&=unsafe{IsWindowEnabled(state.controls.lock_unlock)==0};
    state.lock_busy=false;state.lock_rows[0].until=0;state.update_lock_button();ok&=state.selected_lock().is_none()&&unsafe{IsWindowEnabled(state.controls.lock_unlock)==0};
    state.lock_rows.clear();unsafe{SendMessageW(state.controls.lock_grid,0x1009,0,0);}
    state.command(hwnd,ID_OVERVIEW);
    // E199 regression exercises the actual window labels and expiry lane.
    state.pda_tab=true;state.layout(hwnd,false);
    state.roster_rows=vec![("PDA · PICKER · Fixture E1".into(),None,None,None),("WEB · ADMIN · Fixture E2".into(),None,None,None)];state.render_roster(hwnd);
    ok&=state.roster_visible.len()==2&&state.roster_cells.len()==2&&state.roster_row_at(0).is_some();
    ok&=unsafe{SendMessageW(SendMessageW(state.controls.pda_rows,0x101f,0,0) as H,0x1200,0,0)==11};
    state.activate_roster_cell(hwnd,-1,8,false);state.activate_roster_cell(hwnd,0,7,false);ok&=matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    state.command(hwnd,ID_ROSTER_FILTER_FIRST+3);ok&=state.roster_visible.len()==1&&state.roster_visible[0].0.contains("E1");state.clear_roster_rows();
    // Exercise real contact-choice and multiline editor HWNDs. Only the
    // isolated local action receiver is attached; never contact a provider.
    let target=supra_agent_core::picker_admin::Target{user:"picker-fixture".into(),uid:"uid-fixture".into(),generation:3,label:"Fixture Picker".into()};
    state.roster_rows=vec![("Fixture Picker".into(),Some(target.clone()),None,None)];
    state.prompt_roster(hwnd,ProofKind::RosterChoice,RosterPrompt::ChoiceSingle(target.clone()));
    if let Some((popup,direct,chat,cancel))=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit,p.yes,p.no))){
        ok&=read_text(direct,128)=="Gọi thẳng về bàn CV"&&read_text(chat,128)=="Gửi nội dung chat"&&read_text(cancel,128)=="Hủy";
        unsafe{SendMessageW(popup,WM_COMMAND,1,0);}
        state.accept_proof(hwnd);
        if let Some((popup,edit,counter,send))=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit,p.counter,p.yes))){
            ok&=read_text(send,128)=="Gửi"&&read_text(counter,128)=="0 / 200";
            let enter=Msg{hwnd:edit,msg:0x100,w:13,l:0,time:0,point:Point::default(),private:0};
            ok&=!proof_key(&enter);
            // WM_SETTEXT does not send EN_CHANGE on ES_MULTILINE;
            // use native edit insertion, which exercises the real notification.
            unsafe{SendMessageW(edit,0x00c2,1,wide("A\r\nB").as_ptr() as isize);}
            ok&=read_text(counter,128)=="4 / 200";
            unsafe{SendMessageW(popup,WM_COMMAND,1,0);}
            state.accept_proof(hwnd);
            ok&=matches!(rx.try_recv(),Ok(Action::PickerContact(targets,supra_agent_core::picker_admin::ContactKind::Chat(message))) if targets.len()==1&&targets[0].same(&target)&&message=="A\r\nB");
        }else{ok=false;}
    }else{ok=false;}
    cancel_proof();state.busy=false;state.ui_busy.store(false,Ordering::Release);
    // Replacing a selected session while the chat editor is open must not
    // retarget its text to the new session; canceling the group choice is inert.
    state.prompt_roster(hwnd,ProofKind::RosterChat,RosterPrompt::Chat(target.clone()));
    if let Some((popup,edit))=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit))){
        let mut replacement=target.clone();replacement.generation+=1;
        state.roster_rows=vec![("Fixture Picker".into(),Some(replacement),None,None)];
        unsafe{SendMessageW(edit,0x00c2,1,wide("Fixture stale message").as_ptr() as isize);SendMessageW(popup,WM_COMMAND,1,0);}
        state.accept_proof(hwnd);
        ok&=!state.busy&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    }else{ok=false;}
    state.prompt_roster(hwnd,ProofKind::RosterChoice,RosterPrompt::ChoiceGroup(vec![target]));
    if let Some(popup)=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|p.hwnd)){
        unsafe{SendMessageW(popup,WM_CLOSE,0,0);}
        state.accept_proof(hwnd);
        ok&=!proof_open()&&!state.busy&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    }else{ok=false;}
    cancel_proof();state.roster_prompt=None;state.clear_roster_rows();
    let before=state.roster_notices.len();
    state.notify_roster(hwnd," ".into());ok&=state.roster_notices.len()==before;
    for i in 0..6{state.notify_roster(hwnd,format!("Fixture result {i}"));}
    ok&=state.roster_notices.len()==5&&state.roster_notices[0].0=="Fixture result 1"&&state.roster_notices[4].0=="Fixture result 5";
    // Last rendered label must contain the newest result even if a small
    // window cannot fit all five notices at once.
    ok&=state.controls.roster_notices.iter().any(|h|read_text(*h,128)=="Fixture result 5");
    state.roster_notices[0].1=Instant::now();
    state.expire_roster_notices(hwnd);
    ok&=state.roster_notices.len()==4&&state.roster_notices.last().is_some_and(|v|v.0=="Fixture result 5");
    for (_,until) in &mut state.roster_notices{*until=Instant::now();}
    state.expire_roster_notices(hwnd);
    ok&=state.roster_notices.is_empty()&&state.controls.roster_notices.iter().all(|h|read_text(*h,128).is_empty());
    state.pda_tab=false;state.layout(hwnd,false);
    // E179: page and exact global row mapping; no live WMS or provider.
    state.web_open=true;state.web_locked=true;state.command(hwnd,ID_MANUAL_TAB);
    state.manual_rows=(0..50).map(|i|(format!("100000{i:02}"),"READY")).collect();state.manual_dirty=true;state.manual_pager();
    ok&=state.manual_rendered>0&&state.manual_rendered<50;
    state.command(hwnd,ID_MANUAL_NEXT);let expected=state.manual_slots;
    ok&=state.manual_page==1&&state.manual_rendered>0;
    state.activate_manual_cell(0,0);ok&=matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    state.activate_manual_cell(-1,1);ok&=matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    state.activate_manual_cell(0,1);
    ok&=matches!(rx.try_recv(),Ok(Action::ManualConfirm(Some((i,code)))) if i==expected&&code==format!("100000{expected:02}"));
    state.busy=false;state.ui_busy.store(false,Ordering::Release);state.clear_manual_rows();state.web_open=false;
    state.command(hwnd,ID_OVERVIEW);
    text(state.controls.user,"fixture-agent");
    state.command(hwnd,ID_LOGOUT);
    let popup=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit)));
    if let Some((p,edit))=popup{
        unsafe{SendMessageW(p,WM_COMMAND,1,0);}
        ok&=proof_open()&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
        text(edit,"synthetic-proof");unsafe{SendMessageW(p,WM_CLOSE,0,0);}
        ok&=!proof_open()&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    }else{ok=false;}
    state.command(hwnd,ID_LOGOUT);
    let popup=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit)));
    if let Some((p,edit))=popup{
        text(edit,"synthetic-proof");unsafe{SendMessageW(p,WM_COMMAND,1,0);}
        state.accept_proof(hwnd);ok&=matches!(rx.try_recv(),Ok(Action::Logout(ref proof)) if proof.0=="synthetic-proof");
    }else{ok=false;}
    cancel_proof();state.busy=false;state.ui_busy.store(false,Ordering::Release);
    state.web_open=true;state.web_locked=true;state.pda_tab=true;
    for (kind,expected) in [(ProofKind::Exit,0),(ProofKind::UnlockWeb,1),(ProofKind::StopWeb,2),(ProofKind::Bulk(3),3)]{
        state.prompt_proof(hwnd,kind);
        let popup=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit,p.yes)));
        if let Some((p,edit,yes))=popup{
            ok&=read_text(yes,128)==kind.confirm_label();
            text(edit,"synthetic-proof");unsafe{SendMessageW(p,WM_COMMAND,1,0);}
            state.accept_proof(hwnd);
            ok&=matches!((expected,rx.try_recv()),(0,Ok(Action::Exit(_)))|(1,Ok(Action::UnlockWeb(_)))|(2,Ok(Action::StopWeb(_)))|(3,Ok(Action::BulkApply(3,_))));
        }else{ok=false;}
        state.busy=false;state.ui_busy.store(false,Ordering::Release);
    }
    state.prompt_proof(hwnd,ProofKind::Logout);
    let popup=PROOF_UI.with(|s|s.borrow().as_ref().map(|p|(p.hwnd,p.edit)));
    if let Some((p,edit))=popup{
        text(edit,"synthetic-proof");unsafe{SendMessageW(p,WM_COMMAND,1,0);}
        text(state.controls.user,"other-fixture");state.accept_proof(hwnd);
        ok&=!state.busy&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    }else{ok=false;}
    cancel_proof();state.web_open=false;state.pda_tab=false;state.layout(hwnd,false);
    state.authenticated=false;state.usage_busy=false;
    state.command(hwnd,ID_NETWORK_CONFIG);state.command(hwnd,ID_NETWORK_TEST);
    state.command(hwnd,ID_NETWORK_REFRESH);state.command(hwnd,ID_SKU_REFRESH);
    state.command(hwnd,ID_SHIFT_EXTEND);state.command(hwnd,ID_HANDOFF_REFRESH);
    state.command(hwnd,ID_USAGE_REFRESH);
    ok&=!state.busy&&!state.usage_busy&&matches!(rx.try_recv(),Err(mpsc::TryRecvError::Empty));
    // Drop the fixture sender before entering the ordinary window smoke.
    state.tx=None;state.configured=false;state.usage_allowed=false;state.usage_tab=false;
    state.handoff_owner=false;state.shift=Default::default();state.admission=UiAdmission::Live;
    state.update();ok
}
fn startup_smoke()->io::Result<i32>{
    let (hwnd,controls)=create_window()?;
    let icon=agent_icon();
    // Verify the real PE resource, window class and actual tray-add payload.
    let icon_ok=!icon.is_null()&&unsafe{GetClassLongPtrW(hwnd,-14)}==icon as usize&&tray_icon_data(hwnd).icon==icon;
    controls.layout(hwnd,true,false,false,false,false,false,false,false,false,false,false,true,0,false);
    // Exercise the actual report control, including a non-first column,
    // without loading any local session or history.
    let mut synthetic=HistoryView{day:"2026-12-07".into(),keys:vec!["fixture-a".into()],rows:vec![std::array::from_fn(|i|format!("test-{i}"))]};
    render_history(controls.history_grid,controls.history_status,&synthetic);
    let mut buffer=[0u16;64];
    let mut item:ListItem=unsafe{std::mem::zeroed()};
    item.subitem=10;item.text=buffer.as_mut_ptr();item.max=buffer.len() as i32;
    let count=unsafe{SendMessageW(controls.history_grid,0x1004,0,0)};
    let len=unsafe{SendMessageW(controls.history_grid,0x1073,0,&mut item as *mut _ as isize)};
    let history_ok=count==1&&len==7&&String::from_utf16_lossy(&buffer[..7])=="test-10";
    let mut next=synthetic.clone();next.keys.insert(0,"fixture-b".into());next.rows.insert(0,std::array::from_fn(|i|format!("new-{i}")));
    next.rows[1][10]="updated".into();
    let updated=update_history(controls.history_grid,controls.history_status,&synthetic,&next);
    item.item=1;buffer.fill(0);item.text=buffer.as_mut_ptr();
    let len=unsafe{SendMessageW(controls.history_grid,0x1073,1,&mut item as *mut _ as isize)};
    let history_ok=history_ok&&updated&&len==7&&String::from_utf16_lossy(&buffer[..7])=="updated"&&unsafe{SendMessageW(controls.history_grid,0x1004,0,0)==2};
    synthetic.keys.clear();synthetic.rows.clear();
    let history_ok=history_ok&&update_history(controls.history_grid,controls.history_status,&next,&synthetic)&&unsafe{SendMessageW(controls.history_grid,0x1004,0,0)==0};
    // Verify actual native Usage report controls with a provider-shaped offline
    // snapshot. No network, session or business mutation in startup smoke.
    let usage_row:[String;13]=["Metric","Firestore","PROJECT","N/A","NO_DATA","Chưa có mẫu","N/A","N/A","N/A","N/A","N/A","N/A","N/A"].map(str::to_owned);
    let cards_ok=agent_usage_cards::smoke(controls.usage_cards);
    let usage_ok=cards_ok&&render_report(controls.usage_grid,&[usage_row])&&unsafe{SendMessageW(controls.usage_grid,0x1004,0,0)==1};
    unsafe{SendMessageW(controls.usage_grid,0x1009,0,0);}
    let labels=read_text(controls.login,128)=="Đăng nhập"&&
        read_text(controls.web_open,128)=="Mở Web Agent"&&read_text(controls.web_reset,128)=="Xóa phiên Web"&&
        read_text(controls.storage_open,128)=="Mở thư mục dữ liệu"&&read_text(controls.storage_move,128)=="Đổi nơi lưu trữ"&&
        read_text(controls.repair_button,128)=="Tải Web Agent"&&read_text(controls.storage_refresh,128)=="Làm mới dung lượng"&&
        read_text(controls.theme_caption,128)=="SÁNG        AUTO        TỐI"&&unsafe{SendMessageW(controls.theme_track,0x401,0,0)==0&&SendMessageW(controls.theme_track,0x402,0,0)==2&&SendMessageW(controls.theme_track,0x400,0,0)==agent_theme::choice().index() as isize}&&
        (if RELEASE_PARITY_READY{read_text(controls.runtime,256).contains("chưa xác minh")}else{read_text(controls.runtime,256).contains("Không dùng vận hành")});
    // Native message-level regression: fake only shell availability in this
    // offline smoke. Exercise the real SC_MINIMIZE, tray restore and SC_CLOSE
    // handlers on one HWND. No authenticated session or provider requests.
    let mut state=State{admission:UiAdmission::Live,controls,configured:false,busy:false,ui_busy:Arc::new(AtomicBool::new(false)),authenticated:false,tx:None,rx:None,
        web_tab:false,manual_tab:false,sku_tab:false,pda_tab:false,shift_tab:false,history_tab:false,history_view:Default::default(),history_dirty:true,lock_tab:false,lock_rows:vec![],lock_busy:false,shift:Default::default(),last_shift_prompt:None,network_busy:false,roster_busy:false,kick_busy:false,roster_notices:Vec::new(),roster_rows:Vec::new(),roster_visible:Vec::new(),roster_cells:Vec::new(),roster_prompt:None,pda_targets:vec![],pda_remote_targets:vec![],own_calls:vec![],sku_ready:false,sku_busy:false,web_open:false,web_locked:true,web_window:None,visual_due:false,visual_last:None,tray_available:true,tray_recreated:0,manual_rows:Vec::new(),manual_page:0,manual_slots:1,manual_rendered:0,manual_dirty:true,last_consent_id:None,handoff_choices:Vec::new(),handoff_owner:false,desktop:None,desktop_tray:String::new(),performance_tab:false,desktop_ms:1000,desktop_active:false,desktop_epoch:0,usage_tab:false,usage_allowed:false,usage_busy:false,usage_range:UsageWindow::Day,usage_details:false,usage_cache:Default::default(),update_busy:false,update_canceling:false,update_repair:false,update_percent:0,update_ready:false,repair_ready:false,bundle_ready:false,storage_measure_busy:false,support_busy:false,log_busy:false,nav_offset:0,nav_last:0,autostart:None,web_monitor:None};
    let business_ui_ok=isolated_business_ui_smoke(&mut state,hwnd);
    // Explicitly select the resource pane at compact sizes for the existing
    // tray telemetry regression; still require native chart visibility.
    state.controls.compact_page.set(2);state.layout(hwnd,false);
    STATE.with(|slot|*slot.borrow_mut()=Some(state));
    restore_presentation(hwnd);
    unsafe{SendMessageW(hwnd,WM_SYSCOMMAND,SC_MINIMIZE,0);}
    let hidden=unsafe{IsWindow(hwnd)!=0&&IsWindowVisible(hwnd)==0};
    let desktop_hidden=STATE.with(|s|s.borrow().as_ref().is_some_and(|s|!s.desktop_active));
    // Native modeless popup smoke: explicit button dispatch only, no provider.
    let (tx,rx)=mpsc::channel();
    let n=Notice{request_id:"synthetic-smoke".into(),expires_at_ms:usage_guard::now_ms()+120_000};
    let popup_ok=if show_consent(hwnd,n,tx).is_ok(){
        let popup=CONSENT_UI.with(|s|s.borrow().as_ref().map(|p|p.hwnd));
        if let Some(p)=popup{unsafe{SendMessageW(p,WM_COMMAND,ID_VPS_DEFER as usize,0);}}
        let clicked=matches!(rx.try_recv(),Ok(Action::VpsDecision(id,Decision::Defer)) if id=="synthetic-smoke");
        close_consent();clicked
    }else{false};
    let (reply,answer)=mpsc::channel();
    let sku_popup_ok=if show_sku_approval(hwnd,"Synthetic SKU conflict",reply).is_ok(){
        let popup=SKU_APPROVAL_UI.with(|s|s.borrow().as_ref().map(|p|p.hwnd));
        if let Some(p)=popup{unsafe{SendMessageW(p,WM_CLOSE,0,0);}}
        matches!(answer.try_recv(),Ok(false))
    }else{false};
    unsafe{SendMessageW(hwnd,WM_TRAY,1,0x203);}
    let restored=unsafe{IsWindow(hwnd)!=0&&IsWindowVisible(hwnd)!=0};
    let desktop_restored=STATE.with(|s|s.borrow().as_ref().is_some_and(|s|s.desktop_active&&read_text(s.controls.desktop_values,512).contains("Agent: CPU")&&unsafe{IsWindowVisible(s.controls.desktop_chart)!=0}));
    unsafe{SendMessageW(hwnd,WM_SYSCOMMAND,0xf060,0);}
    let closed=unsafe{IsWindow(hwnd)==0};
    if !closed{unsafe{DestroyWindow(hwnd);}}
    STATE.with(|slot|{slot.borrow_mut().take();});
    Ok(if icon_ok&&labels&&hidden&&restored&&closed&&popup_ok&&sku_popup_ok&&history_ok&&desktop_hidden&&desktop_restored&&usage_ok&&business_ui_ok{0}else{2})
}
fn config()->Option<(&'static str,&'static str)>{
    // Only the existing protected build inputs. Never log these or embed
    // a repository secret in source; ordinary PR CI leaves them absent.
    let key=option_env!("FIREBASE_API_KEY_BETA")?;
    let configured=option_env!("AGENT_LOG_GATEWAY_URL_BETA").unwrap_or("");
    let url=if configured.trim().is_empty()||configured.contains("__"){""}else{configured};
    supra_agent_core::windows_http::valid_build_config(key,url).then_some((key,url))
}
pub fn watchdog_allowed()->bool{RELEASE_PARITY_READY&&config().is_some()}
pub fn run()->io::Result<i32>{
    if std::env::args().skip(1).any(|a|a=="--startup-smoke"){return startup_smoke();}
    let instance=match MainInstance::acquire()?{Launch::Existing{..}=>return Ok(0),Launch::First(x)=>x};
    let local_base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
        .ok_or_else(||io::Error::other("LOCAL_APP_DATA_INVALID"))?;
    if !supra_agent_core::distribution::startup_allowed(&local_base)?{
        unsafe{MessageBoxW(ptr::null_mut(),wide("Bộ cài Rust chưa hoàn tất. Chạy lại bộ cài đã xác minh trước khi mở Agent.").as_ptr(),
            wide("SUPRA Inventory Agent Rust").as_ptr(),0x10);}
        return Ok(2);
    }
    let _=supra_agent_core::distribution::cleanup_ota_stages(&local_base);
    let helper_guard=supra_agent_core::windows_host_window::OwnedHelperGuard::start();
    agent_theme::load(&local_base);
    let (hwnd,controls)=create_window()?;
    let helper_audit=helper_guard.capture();
    let helper_issue=!helper_guard.active()||helper_audit.exposed!=0||helper_audit.failed!=0;
    let mut state=State{admission:UiAdmission::Live,controls,configured:false,busy:false,ui_busy:Arc::new(AtomicBool::new(false)),authenticated:false,tx:None,rx:None,
        web_tab:false,manual_tab:false,sku_tab:false,pda_tab:false,shift_tab:false,history_tab:false,history_view:Default::default(),history_dirty:true,lock_tab:false,lock_rows:vec![],lock_busy:false,shift:Default::default(),last_shift_prompt:None,network_busy:false,roster_busy:false,kick_busy:false,roster_notices:Vec::new(),roster_rows:Vec::new(),roster_visible:Vec::new(),roster_cells:Vec::new(),roster_prompt:None,pda_targets:vec![],pda_remote_targets:vec![],own_calls:vec![],sku_ready:false,sku_busy:false,web_open:false,web_locked:true,web_window:None,visual_due:false,visual_last:None,
        tray_available:tray_add(hwnd),tray_recreated:unsafe{RegisterWindowMessageW(wide("TaskbarCreated").as_ptr())},manual_rows:Vec::new(),manual_page:0,manual_slots:1,manual_rendered:0,manual_dirty:true,last_consent_id:None,handoff_choices:Vec::new(),handoff_owner:false,desktop:None,desktop_tray:String::new(),performance_tab:false,desktop_ms:1000,desktop_active:false,desktop_epoch:0,usage_tab:false,usage_allowed:false,usage_busy:false,usage_range:UsageWindow::Day,usage_details:false,usage_cache:Default::default(),update_busy:false,update_canceling:false,update_repair:false,update_percent:0,update_ready:false,repair_ready:false,bundle_ready:false,storage_measure_busy:false,support_busy:false,log_busy:false,nav_offset:0,nav_last:0,autostart:None,web_monitor:None};
    state.bundle_ready=supra_agent_core::distribution::web_bundle_available(&local_base);
    let mut worker_handle=None;
    // A held candidate never constructs a live authenticated worker, even
    // if protected build inputs were supplied. Offline smoke returns above.
    if let Some((key,url))=if RELEASE_PARITY_READY{config()}else{None}{
        let base=std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
            .and_then(|p|LocalPaths::from_local_app_data(&p)).ok_or_else(||io::Error::other("LOCAL_APP_DATA_INVALID"))?;
        let id=windows_session::load_or_create_instance_id(&base.instance_id)?;
        let machine=std::env::var("COMPUTERNAME").map_err(|_|io::Error::other("MACHINE_NAME_UNAVAILABLE"))?;
        let runtime=SessionRuntime::new(base,id,machine,key,url).map_err(|_|io::Error::other("SESSION_RUNTIME_INVALID"))?;
        let (commands,rx)=mpsc::channel();let (events,results)=mpsc::channel();
        let window=hwnd as usize;
        let wakes=commands.clone();
        let ui_busy=state.ui_busy.clone();
        worker_handle=Some(thread::spawn(move||worker(runtime,rx,wakes,events,window,ui_busy,helper_issue)));
        state.tx=Some(commands);state.rx=Some(results);state.configured=true;
        state.autostart=supra_agent_core::windows_startup::initialize().ok();
        state.start(Action::Restore);
    }else{
        text(state.controls.status,if RELEASE_PARITY_READY{"Bản CI chưa có cấu hình xác thực; không kết nối máy chủ."}else{"Bản nội bộ chưa đạt điều kiện vận hành; không kết nối máy chủ."});
    }
    state.update();
    let auto_started=RELEASE_PARITY_READY&&state.tray_available&&std::env::args().skip(1).any(|a|a=="--autostart");
    STATE.with(|slot|*slot.borrow_mut()=Some(state));
    if !auto_started{restore_presentation(hwnd);unsafe{UpdateWindow(hwnd);}}
    let outcome=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||->io::Result<i32>{
    let code='run:loop{
        let mut msg=Msg{hwnd:ptr::null_mut(),msg:0,w:0,l:0,time:0,point:Point::default(),private:0};
        while unsafe{PeekMessageW(&mut msg,ptr::null_mut(),0,0,1)}!=0{
            if msg.msg==WM_QUIT{break 'run msg.w as i32;}
            if !proof_key(&msg)&&!route_sidebar_wheel(&msg)&&!route_usage_wheel(&msg){unsafe{TranslateMessage(&msg);DispatchMessageW(&msg);}}
        }
        if instance.wait_ui()?{
            let state=STATE.with(|slot|slot.borrow_mut().take());
            if let Some(mut state)=state{
                state.restore_from_tray(hwnd);
                STATE.with(|slot|*slot.borrow_mut()=Some(state));
                if DEFERRED_WORKER.with(|v|v.replace(false)){unsafe{PostMessageW(hwnd,WM_WORKER,0,0);}}
            }
        }
    };
    Ok(code)
    }));
    let crash=!matches!(&outcome,Ok(Ok(_)));
    STATE.with(|slot|{
        if let Some(state)=slot.borrow_mut().take(){
            if let Some(tx)=state.tx{let _=tx.send(if crash{Action::CrashShutdown}else{Action::Shutdown});}
        }
    });
    let stopped=worker_handle.map_or(Ok(()),|handle|worker_exit_result(handle.join()));
    agent_theme::clear();
    let result=outcome.unwrap_or_else(|_|Err(io::Error::other("AGENT_UI_PANIC")));
    result.and_then(|code|stopped.map(|_|code))
}

fn worker_exit_result(result:thread::Result<io::Result<()>>)->io::Result<()>{
    result.unwrap_or_else(|_|Err(io::Error::other("AGENT_WORKER_PANIC")))
}
#[cfg(test)]
#[test]fn worker_exit_propagates_cleanup_failure_and_panic(){
    assert!(worker_exit_result(thread::spawn(||Ok(())).join()).is_ok());
    assert!(worker_exit_result(thread::spawn(||Err(io::Error::other("cleanup"))).join()).is_err());
    assert!(worker_exit_result(thread::spawn(||panic!("synthetic worker panic")).join()).is_err());
}

#[cfg(test)]
mod handoff_tests{
    use super::*;
    #[test]fn history_same_day_updates_by_identity_and_rebuilds_on_reorder(){
        let make=|day:&str,keys:&[&str]|HistoryView{day:day.into(),keys:keys.iter().map(|k|k.to_string()).collect(),rows:keys.iter().map(|k|std::array::from_fn(|i|format!("{k}-{i}"))).collect()};
        let old=make("20261209",&["b","a","gone"]);let mut new=make("20261209",&["c","b","a"]);new.rows[1][5]="Đã xác nhận".into();
        assert_eq!(history_edits(&old,&new),Some(vec![HistoryEdit::Delete(2),HistoryEdit::Insert(0),HistoryEdit::Update{old:0,new:1}]));
        assert_eq!(history_edits(&new,&new),Some(vec![]));
        assert!(history_edits(&old,&make("20261209",&["a","b"])).is_none());
        assert!(history_edits(&old,&make("20261210",&["b"])).is_none());
        assert!(history_edits(&old,&make("20261209",&["b","b"])).is_none());
    }
    #[test]fn history_anchor_never_retargets_selected_request_on_reorder(){
        let old=HistoryView{day:"20261209".into(),keys:vec!["a".into(),"b".into()],rows:vec![]};
        let new=HistoryView{day:old.day.clone(),keys:vec!["b".into(),"c".into(),"a".into()],rows:vec![]};
        assert_eq!(history_anchor(&old,&new,0),Some(2));assert_eq!(history_anchor(&old,&new,1),Some(0));
        let tomorrow=HistoryView{day:"20261210".into(),..new};assert_eq!(history_anchor(&old,&tomorrow,0),None);
    }
    #[test]fn history_widths_keep_minima_and_grow_only_source_columns(){
        let floor=HISTORY_MIN;let pref=floor.map(|v|v+30);let sum=floor.iter().sum::<i32>();
        assert_eq!(history_widths(floor,pref,sum-1,460),floor);
        assert_eq!(history_widths(floor,pref,sum+165,460),floor.map(|v|v+15));
        let wide=history_widths(floor,pref,sum+800,460);
        for i in 0..11{assert!(wide[i]>=pref[i]&&wide[i]<=460);if ![2,5,6,10].contains(&i){assert_eq!(wide[i],pref[i]);}}
        assert!(wide.iter().sum::<i32>()<=sum+800);
    }
    #[test]fn v195_overview_ratio_and_compact_boundary(){
        assert_eq!(overview_geometry(1200,1000),OverviewGeometry{upper:400,lower:600,left:840,agent:260,wide:true});
        assert!(!overview_geometry(1023,1000).wide);
        assert!(!overview_geometry(1024,937).wide);
        assert!(overview_geometry(1024,938).wide);
        for (w,h) in [(650,600),(1000,700),(1500,1000)]{
            let g=overview_geometry(w,h);assert_eq!(g.upper+g.lower,h);assert!(g.left<=w&&g.agent<=g.upper);
        }
    }
    #[test]fn sidebar_scroll_keeps_fixed_rows_and_footer_accessible(){
        assert_eq!(nav_window(560,10,0),(0,10,false));
        assert_eq!(nav_window(500,10,99),(2,8,true));
        assert_eq!(nav_window(400,4,99),(0,7,false));
    }
    #[test]fn roster_toolbar_measures_and_keeps_actions_reachable(){
        let widths=[100,90,75,95,90,100,90,75,80,90];
        let (wide,extent)=roster_toolbar_positions(1200,4,&widths,6);assert_eq!(extent,1200);assert_eq!(wide.last().unwrap().0+wide.last().unwrap().1,1200);
        let (narrow,extent)=roster_toolbar_positions(360,4,&widths,6);assert!(extent>360);
        assert_eq!(narrow.iter().map(|p|p.1).collect::<Vec<_>>(),widths);
        for pair in narrow.windows(2){assert_eq!(pair[0].0+pair[0].1+4,pair[1].0);}
        let limit=extent-360;let last=narrow.last().unwrap();assert_eq!(last.0+last.1-limit,360);
        assert_eq!(roster_scroll_position(7,0,0,360,limit,32),limit);
        assert_eq!(roster_scroll_position(0,0,0,360,limit,32),0);
        assert_eq!(roster_scroll_position(5,0,123,360,limit,32),123);
        assert_eq!(roster_scroll_position(3,limit-1,0,360,limit,32),limit);
        assert_eq!(roster_scroll_position(6,limit,0,360,limit,32),0);
        assert_eq!(roster_toolbar_positions(30,4,&[100],6),(vec![(0,100)],100));
    }
    #[test]fn roster_filter_uses_typed_source_fields_not_status_or_display_separator(){
        use supra_agent_core::roster_view::{self,Filter};
        let d=roster_view::detail(Filter::Picker,"Fixture Contractor","E1","Fixture Name","Picker","PDA","","","PDA_READY","LOGIN",Some(true));
        let r=("Fixture".into(),None,None,Some(d));
        assert!(roster_visible(&r,Filter::Picker,"contractor"));assert!(roster_visible(&r,Filter::All,"e1"));
        assert!(!roster_visible(&r,Filter::Picker,"PDA_READY"));assert!(!roster_visible(&r,Filter::Agent,""));
    }
    #[test]fn v195_roster_action_cells_require_exact_typed_targets_and_owner_call(){
        use supra_agent_core::{picker_admin::{Target,CallRef},remote_control::Target as Remote};
        let t=Target{user:"p".into(),uid:"u".into(),generation:3,label:"fixture".into()};
        let row=("fixture".into(),Some(t),None,None);
        let calls=[CallRef{user:"p".into(),id:"fixture".into(),sender:"agent".into(),until:100}];
        let cells=roster_action_cells(&row,&calls,false,99);
        assert_eq!(&cells[8..],&["Kích User","Liên hệ picker","Kết thúc"]);
        assert!(roster_action_cells(&row,&calls,false,100)[10].is_empty());
        let remote=("fixture".into(),None,Remote::agent("agent-fixture","admin"),None);
        assert!(roster_action_cells(&remote,&[],false,0)[8].is_empty());
        assert_eq!(roster_action_cells(&remote,&[],true,0)[8],"Kích User");
        let web=("fixture".into(),None,Remote::web("web-fixture",3),None);
        assert_eq!(roster_action_cells(&web,&[],false,0)[8],"Kích User");
        assert!(ProofKind::RosterRemote.action(SecretText("fixture".into())).is_none());
        for dpi in [96,120,144]{
            let widths=roster_widths(2000,dpi);
            assert!(widths.iter().all(|w|*w>=20));assert!(widths.iter().sum::<i32>()<=2000);
        }
    }
    #[test]fn roster_scroll_does_not_retarget_replaced_generation(){
        use supra_agent_core::picker_admin::{Target,Row};
        let row=|g|->Row{("fixture".into(),Some(Target{user:"p".into(),uid:"u".into(),generation:g,label:"fixture".into()}),None,None)};
        let old=row(1);assert_eq!(roster_anchor(&old,&[row(2),row(1)]),Some(1));
        assert_eq!(roster_anchor(&old,&[row(2)]),None);
        assert_eq!(roster_anchor(&old,&[row(1),row(1)]),None);
    }
    #[test]fn responsive_report_widths_keep_minima_and_exact_available_space(){
        assert_eq!(report_widths([20,20,20],[17,20,13],50),[20,20,20]);
        let fit=report_widths([20,20,20],[17,20,13],211);
        assert_eq!(fit.iter().sum::<i32>(),211);assert!(fit.iter().all(|v|*v>=20));
        let sku=report_widths([80,85,85,85,90,150],[1,1,1,1,2,4],900);
        assert_eq!(sku.iter().sum::<i32>(),900);assert!(sku[5]>sku[0]);
        assert!(matches!(ProofKind::Sku.action(SecretText("fixture".into())),Some(Action::SkuManual(_))));
    }
    #[test]fn sku_typed_errors_preserve_v195_http_and_approval_messages(){
        use supra_agent_core::sku_publish::Error::*;
        assert_eq!(sku_error(&WorkerTransport),sku_error(&WorkerHttp(503)));
        assert_eq!(sku_error(&WorkerHttp(502)),sku_error(&WorkerHttp(504)));
        assert_eq!(sku_error(&WorkerHttp(403)),sku_error(&WorkerHttp(409)));
        assert_ne!(sku_error(&WorkerHttp(403)),sku_error(&WorkerHttp(503)));
        assert_eq!(sku_error(&ApprovalRequired),"Chưa xác nhận cách xử lý dữ liệu SKU bị trùng hoặc mâu thuẫn.");
    }
    #[test]fn usage_wheel_uses_pointer_and_half_open_content_bounds(){
        let page=Rect{left:200,top:96,right:900,bottom:750};
        let view=Rect{left:200,top:348,right:900,bottom:750};
        for (x,y,expected) in [(201,349,Some(true)),(899,749,Some(true)),
            (200,348,Some(true)),(200,96,Some(false)),(500,347,Some(false)),
            (199,350,None),(900,350,None),(201,95,None),(201,750,None)]{
            assert_eq!(usage_wheel_route(&Point{x,y},&page,&view),expected);
        }
    }
    #[test]fn proof_dialog_keyboard_order(){
        assert_eq!([0,1,2].map(|i|proof_tab_index(i,false)),[1,2,0]);
        assert_eq!([0,1,2].map(|i|proof_tab_index(i,true)),[2,0,1]);
        assert!(matches!(ProofKind::ResetWeb.action(SecretText("fixture".into())),Some(Action::ResetWeb(_))));
    }
    #[test]
    fn serialized_handoff_requires_every_local_fence(){
        assert!(safe_serial_handoff(true,true,false,true,false,true));
        assert!(!safe_serial_handoff(false,true,false,true,false,true));
        assert!(!safe_serial_handoff(true,false,false,true,false,true));
        assert!(!safe_serial_handoff(true,true,true,true,false,true));
        assert!(!safe_serial_handoff(true,true,false,false,false,true));
        assert!(!safe_serial_handoff(true,true,false,true,true,true));
        assert!(!safe_serial_handoff(true,true,false,true,false,false));
        assert!(!native_handoff_idle(0,&AtomicBool::new(false)));
        assert!(!native_handoff_idle(1,&AtomicBool::new(true)));
        assert!(!local_proof(true,true,false).safe_handoff);
    }
}
