//! Native presentation adapter for the exact v2 Host window.
//! No navigation, external browser manipulation, polling or unlock bypass.
#![cfg(windows)]
use crate::windows_host_owner::process_birth;
use std::{ffi::c_void,io,ptr};
type H=*mut c_void;
const HOST_CLASS:&str="SupraInventoryRustV2WebView2Host";
const HOST_TITLE:&str="SUPRA Confirm PickList · Agent";
const WS_CHILD:i32=0x40000000;
const SWP_NOZORDER:u32=4;
const SWP_NOACTIVATE:u32=0x10;
const SWP_FRAMECHANGED:u32=0x20;
const SWP_SHOWWINDOW:u32=0x40;
const INPUT_SHIELD:u32=0x8000+0x341;
const PRESENTATION_SYNC:u32=0x8000+0x342;
const PRESENTATION_STATUS:u32=0x8000+0x343;
#[repr(C)]
#[derive(Default,Clone,Copy)]
struct Point{x:i32,y:i32}
#[repr(C)]
#[derive(Default)]
struct Rect{left:i32,top:i32,right:i32,bottom:i32}
#[link(name="gdi32")]
extern "system"{fn GetPixel(dc:H,x:i32,y:i32)->u32;}
#[link(name="user32")]
extern "system"{
    fn SetWinEventHook(event_min:u32,event_max:u32,module:H,callback:unsafe extern "system" fn(H,u32,H,i32,i32,u32,u32),process:u32,thread:u32,flags:u32)->H;
    fn UnhookWinEvent(hook:H)->i32;
    fn GetWindow(window:H,command:u32)->H;
    fn EnumWindows(callback:unsafe extern "system" fn(H,isize)->i32,param:isize)->i32;
    fn IsWindow(window:H)->i32;
    fn IsWindowVisible(window:H)->i32;
    fn GetWindowThreadProcessId(window:H,pid:*mut u32)->u32;
    fn GetClassNameW(window:H,text:*mut u16,max:i32)->i32;
    fn GetWindowTextW(window:H,text:*mut u16,max:i32)->i32;
    fn GetWindowLongW(window:H,index:i32)->i32;
    fn SetWindowLongW(window:H,index:i32,value:i32)->i32;
    fn GetParent(window:H)->H;
    fn GetForegroundWindow()->H;
    fn GetAncestor(window:H,flags:u32)->H;
    fn GetClientRect(window:H,rect:*mut Rect)->i32;
    fn ClientToScreen(window:H,point:*mut Point)->i32;
    fn WindowFromPoint(point:Point)->H;
    fn IsChild(parent:H,window:H)->i32;
    fn GetDC(window:H)->H;
    fn ReleaseDC(window:H,dc:H)->i32;
    fn SetParent(window:H,parent:H)->H;
    fn ShowWindow(window:H,command:i32)->i32;
    fn SetWindowPos(window:H,after:H,x:i32,y:i32,width:i32,height:i32,flags:u32)->i32;
    fn SendMessageTimeoutW(window:H,msg:u32,w:usize,l:isize,flags:u32,timeout:u32,result:*mut usize)->isize;
}
#[link(name="kernel32")]
extern "system"{
    fn SetLastError(error:u32);
    fn GetLastError()->u32;
}
fn denied()->io::Error{io::Error::new(io::ErrorKind::PermissionDenied,"V2_HOST_WINDOW_NOT_VERIFIED")}
fn pid(window:H)->u32{
    let mut p=0;
    if unsafe{GetWindowThreadProcessId(window,&mut p)}==0{0}else{p}
}
fn text_matches(window:H)->bool{
    let(mut class,mut title)=([0u16;128],[0u16;256]);
    let c=unsafe{GetClassNameW(window,class.as_mut_ptr(),class.len()as i32)};
    let t=unsafe{GetWindowTextW(window,title.as_mut_ptr(),title.len()as i32)};
    c>0&&t>0&&String::from_utf16_lossy(&class[..c as usize])==HOST_CLASS&&
        String::from_utf16_lossy(&title[..t as usize]).starts_with(HOST_TITLE)
}
// E123: framework helpers of this Agent only. Do not hide, destroy,
 // disable, or restyle a foreign HWND, including the separate WebView2 Host.
fn framework_helper(class:&str,title:&str)->bool{
    class.contains("BroadcastEventWindow")||title.starts_with(".NET-BroadcastEventWindow")||
        class.starts_with("GDI+ ")||title=="GDI+ Window"
}
fn helper_window(w:H)->bool{
    if w.is_null()||pid(w)!=std::process::id(){return false;}
    let(mut class,mut title)=([0u16;128],[0u16;256]);
    let c=unsafe{GetClassNameW(w,class.as_mut_ptr(),class.len()as i32)}.max(0)as usize;
    let t=unsafe{GetWindowTextW(w,title.as_mut_ptr(),title.len()as i32)}.max(0)as usize;
    framework_helper(&String::from_utf16_lossy(&class[..c]),&String::from_utf16_lossy(&title[..t]))
}
fn helper_style(old:i32)->i32{(old|0x80)&!0x40000}
fn suppress_helper(w:H)->io::Result<()>{
    if !helper_window(w){return Ok(());}
    let old=style(w,-20)?;let next=helper_style(old);
    if old!=next{
        if pid(w)!=std::process::id(){return Err(denied());}
        set_style(w,-20,next)?;
        if unsafe{SetWindowPos(w,ptr::null_mut(),0,0,0,0,0x37)}==0{return Err(io::Error::last_os_error());}
    }
    Ok(())
}
unsafe extern "system" fn helper_event(_hook:H,_event:u32,w:H,object:i32,child:i32,_thread:u32,_time:u32){
    if object==0&&child==0{let _=suppress_helper(w);}
}
#[derive(Default,Debug)]
pub struct HelperAudit{pub inspected:u32,pub visible:u32,pub unowned:u32,pub exposed:u32,pub failed:u32}
unsafe extern "system" fn audit_helper(w:H,param:isize)->i32{
    if pid(w)!=std::process::id(){return 1;}
    let a=&mut *(param as *mut HelperAudit);
    if a.inspected>=30{return 0;}
    a.inspected+=1;
    if helper_window(w){
        if suppress_helper(w).is_err(){a.failed+=1;}
        if IsWindowVisible(w)!=0{
            a.visible+=1;
            if GetWindow(w,4).is_null(){a.unowned+=1;}
            match style(w,-20){Ok(s) if s==helper_style(s)=>{},Ok(_)=>a.exposed+=1,Err(_)=>a.failed+=1}
        }
    }
    1
}
pub struct OwnedHelperGuard{hook:H}
impl OwnedHelperGuard{
    pub fn start()->Self{
        let hook=unsafe{SetWinEventHook(0x8000,0x8002,ptr::null_mut(),helper_event,std::process::id(),0,0)};
        Self{hook}
    }
    pub fn active(&self)->bool{!self.hook.is_null()}
    pub fn capture(&self)->HelperAudit{
        let mut a=HelperAudit::default();
        unsafe{EnumWindows(audit_helper,&mut a as *mut HelperAudit as isize);}
        a
    }
}
impl Drop for OwnedHelperGuard{fn drop(&mut self){if self.active(){unsafe{UnhookWinEvent(self.hook);}}}}
struct Search{pid:u32,matches:Vec<usize>}
unsafe extern "system" fn collect(window:H,param:isize)->i32{
    let s=&mut *(param as *mut Search);
    if pid(window)==s.pid&&text_matches(window){s.matches.push(window as usize);}
    1
}
fn style(window:H,index:i32)->io::Result<i32>{
    unsafe{SetLastError(0);}
    let value=unsafe{GetWindowLongW(window,index)};
    let e=unsafe{GetLastError()};
    if value==0&&e!=0{Err(io::Error::from_raw_os_error(e as i32))}else{Ok(value)}
}
fn set_style(window:H,index:i32,value:i32)->io::Result<()>{
    unsafe{SetLastError(0);}
    let previous=unsafe{SetWindowLongW(window,index,value)};
    let e=unsafe{GetLastError()};
    if previous==0&&e!=0{Err(io::Error::from_raw_os_error(e as i32))}else{Ok(())}
}
// E196: only aggregate numeric pixel classes may leave this diagnostic.
// No image, raw color, URL, HWND, PID or WMS content is logged.
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub struct PixelSummary{pub white:u8,pub dark:u8,pub dominant:u8}
impl PixelSummary{
    pub fn class(self)->u64{if self.white>=95{1}else if self.dominant>=98{2}else{3}}
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum VisualProbe{Sample(PixelSummary),NotForeground,SmallViewport,OccludedOrUnavailable}
struct Pixels{buckets:[u8;512],white:u8,dark:u8,dominant:u8,count:u8}
impl Default for Pixels{fn default()->Self{Self{buckets:[0;512],white:0,dark:0,dominant:0,count:0}}}
impl Pixels{
    fn add(&mut self,color:u32)->bool{
        if color==u32::MAX||self.count>=96{return false;}
        let(r,g,b)=(color&255,(color>>8)&255,(color>>16)&255);
        if r>=245&&g>=245&&b>=245{self.white+=1;}
        if r<=20&&g<=20&&b<=20{self.dark+=1;}
        let idx=((r/32)<<6|(g/32)<<3|b/32)as usize;
        self.buckets[idx]+=1;self.dominant=self.dominant.max(self.buckets[idx]);self.count+=1;true
    }
    fn summary(&self)->Option<PixelSummary>{
        if self.count!=96{return None;}
        let pct=|n:u8|(u16::from(n)*100/96)as u8;
        Some(PixelSummary{white:pct(self.white),dark:pct(self.dark),dominant:pct(self.dominant)})
    }
}
#[derive(Clone)]
pub struct HostWindow{window:usize,owner:u32,birth:u64,last:Option<(usize,i32,i32)>}
impl HostWindow{
    pub(crate) fn find(owner:u32,birth:u64)->io::Result<Self>{
        if owner==0||process_birth(owner)?!=birth{return Err(denied());}
        let mut s=Search{pid:owner,matches:Vec::new()};
        if unsafe{EnumWindows(collect,(&mut s as *mut Search)as isize)}==0||s.matches.len()!=1{return Err(denied());}
        let window=Self{window:s.matches[0],owner,birth,last:None};window.checked()?;Ok(window)
    }
    fn checked(&self)->io::Result<H>{
        let w=self.window as H;
        if unsafe{IsWindow(w)}==0||pid(w)!=self.owner||process_birth(self.owner)?!=self.birth||!text_matches(w){
            return Err(denied());
        }
        Ok(w)
    }
    /// The parent must be a real window owned by this Agent process. Never
    /// reparent an already embedded Host to an unexpected foreign parent.
    pub fn embed(&mut self,parent:usize,width:i32,height:i32)->io::Result<()>{
        let w=self.checked()?;let p=parent as H;
        if parent==0||p==w||width<1||height<1||unsafe{IsWindow(p)}==0||pid(p)!=std::process::id(){return Err(denied());}
        let old_parent=unsafe{GetParent(w)};
        let old_style=style(w,-16)?;
        let needs_attach=old_parent!=p||old_style&WS_CHILD==0;
        if needs_attach{
            if old_style&WS_CHILD!=0{return Err(denied());}
            let old_ex=style(w,-20)?;
            unsafe{ShowWindow(w,0);}
            let embedded=(old_style|WS_CHILD)&!(0x80000000u32 as i32)&!0x00c00000&!0x00040000;
            let ex=(old_ex|0x80)&!0x00040000;
            if let Err(e)=set_style(w,-16,embedded).and_then(|_|set_style(w,-20,ex)){
                let _=set_style(w,-16,old_style);let _=set_style(w,-20,old_ex);return Err(e);
            }
            unsafe{SetParent(w,p);}
            if unsafe{GetParent(w)}!=p{
                let _=set_style(w,-16,old_style);let _=set_style(w,-20,old_ex);
                return Err(denied());
            }
        }
        if needs_attach||self.last!=Some((parent,width,height))||unsafe{IsWindowVisible(w)}==0{
            let flags=SWP_NOZORDER|SWP_NOACTIVATE|SWP_SHOWWINDOW|if needs_attach{SWP_FRAMECHANGED}else{0};
            if unsafe{SetWindowPos(w,ptr::null_mut(),0,0,width,height,flags)}==0{
                unsafe{ShowWindow(w,0);}return Err(io::Error::last_os_error());
            }
            self.last=Some((parent,width,height));
        }
        Ok(())
    }
    pub fn same_instance(&self,other:&Self)->bool{
        self.window==other.window&&self.owner==other.owner&&self.birth==other.birth
    }
    /// Direct E196 screen classification. Sample only the exact embedded
    /// owned Host, only while its Agent is foreground; abandon on occlusion
    /// or unverifiable window/point. No bitmap allocation or screen storage.
    pub fn visual_probe(&self,parent:usize,main:usize)->VisualProbe{
        let Ok(w)=self.checked()else{return VisualProbe::OccludedOrUnavailable};
        let p=parent as H;let m=main as H;
        if p.is_null()||m.is_null()||pid(p)!=std::process::id()||pid(m)!=std::process::id()||
            unsafe{GetParent(w)}!=p||unsafe{GetAncestor(p,2)}!=m||
            unsafe{IsWindowVisible(p)}==0||unsafe{IsWindowVisible(w)}==0{return VisualProbe::OccludedOrUnavailable;}
        let foreground=||unsafe{GetAncestor(GetForegroundWindow(),2)}==m;
        if !foreground(){return VisualProbe::NotForeground;}
        let mut rect=Rect::default();let mut origin=Point::default();
        if unsafe{GetClientRect(p,&mut rect)}==0||unsafe{ClientToScreen(p,&mut origin)}==0{return VisualProbe::OccludedOrUnavailable;}
        let width=rect.right-rect.left;let height=rect.bottom-rect.top;
        if width<100||height<100{return VisualProbe::SmallViewport;}
        let dc=unsafe{GetDC(ptr::null_mut())};
        if dc.is_null(){return VisualProbe::OccludedOrUnavailable;}
        let mut pixels=Pixels::default();
        let mut valid=true;
        'sample:for y in 0..8{for x in 0..12{
            let pt=Point{x:origin.x+(2*x+1)*(width-1)/24,y:origin.y+(2*y+1)*(height-1)/16};
            let hit=unsafe{WindowFromPoint(pt)};
            if !foreground()||hit.is_null()||(hit!=w&&unsafe{IsChild(w,hit)}==0)||
                !pixels.add(unsafe{GetPixel(dc,pt.x,pt.y)}){
                valid=false;break 'sample;
            }
        }}
        unsafe{ReleaseDC(ptr::null_mut(),dc);}
        if !valid||!foreground()||self.checked().is_err()||unsafe{GetParent(w)}!=p{return VisualProbe::OccludedOrUnavailable;}
        pixels.summary().map(VisualProbe::Sample).unwrap_or(VisualProbe::OccludedOrUnavailable)
    }
    pub fn hide(&mut self)->io::Result<()>{
        let w=self.checked()?;unsafe{ShowWindow(w,0);}self.last=None;Ok(())
    }
    fn message(&self,msg:u32,value:usize)->io::Result<usize>{
        let w=self.checked()?;let mut result=0;
        if unsafe{SendMessageTimeoutW(w,msg,value,0,0x0002,1500,&mut result)}==0{return Err(denied());}
        self.checked()?;Ok(result)
    }
    pub fn protect(&self)->io::Result<()>{
        if self.message(INPUT_SHIELD,1)?!=1{Err(denied())}else{Ok(())}
    }
    pub(crate) fn unlock(&self)->io::Result<()>{
        if self.message(INPUT_SHIELD,0)?!=1{Err(denied())}else{Ok(())}
    }
    /// Repaint on explicit visibility/geometry transitions only, not on
    /// a periodic readiness check. The ACK is not actual pixel proof.
    pub fn presentation_sync(&self)->io::Result<()>{
        if self.message(PRESENTATION_SYNC,0)?!=1{Err(denied())}else{Ok(())}
    }
    pub(crate) fn close_sku_side(&self)->io::Result<()>{
        if self.message(0x8000+0x347,0)?==1{Ok(())}else{Err(denied())}
    }
    pub fn presentation_status(&self)->io::Result<usize>{
        let s=self.message(PRESENTATION_STATUS,0)?;
        if s>7{Err(denied())}else{Ok(s)}
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[repr(C)]
    struct WndClass{style:u32,proc:Option<unsafe extern "system" fn(H,u32,usize,isize)->isize>,
        cls_extra:i32,wnd_extra:i32,instance:H,icon:H,cursor:H,background:H,menu:*const u16,class:*const u16}
    #[link(name="user32")]
    extern "system"{
        fn RegisterClassW(class:*const WndClass)->u16;
        fn CreateWindowExW(ex:u32,class:*const u16,title:*const u16,style:u32,x:i32,y:i32,width:i32,height:i32,
            parent:H,menu:H,instance:H,param:*mut c_void)->H;
        fn DestroyWindow(window:H)->i32;
        fn DefWindowProcW(window:H,msg:u32,w:usize,l:isize)->isize;
    }
    #[link(name="kernel32")]
    extern "system"{fn GetModuleHandleW(name:*const u16)->H;}
    fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
    unsafe extern "system" fn proc(h:H,m:u32,w:usize,l:isize)->isize{
        match m{INPUT_SHIELD if w==1=>1,PRESENTATION_SYNC=>1,PRESENTATION_STATUS=>3,_=>DefWindowProcW(h,m,w,l)}
    }
    struct Window(H);
    impl Drop for Window{fn drop(&mut self){unsafe{DestroyWindow(self.0);}}}
    #[test]fn e123_helper_matching_and_shell_style(){
        for (c,t) in [("BroadcastEventWindow.1",""),("",".NET-BroadcastEventWindow.1"),("GDI+ helper",""),("","GDI+ Window")]{assert!(framework_helper(c,t));}
        assert!(!framework_helper(HOST_CLASS,HOST_TITLE));assert!(!framework_helper("STATIC","Synthetic parent"));
        assert_eq!(helper_style(0x40008),0x88);
        let instance=unsafe{GetModuleHandleW(ptr::null())};
        let create=|title:&str|{
            let w=unsafe{CreateWindowExW(0x40000,wide("STATIC").as_ptr(),wide(title).as_ptr(),0x00cf0000,0,0,100,100,ptr::null_mut(),ptr::null_mut(),instance,ptr::null_mut())};
            assert!(!w.is_null());Window(w)
        };
        let helper=create("GDI+ Window");let normal=create("Synthetic normal");
        let normal_style=style(normal.0,-20).unwrap();let visibility=unsafe{IsWindowVisible(helper.0)};
        suppress_helper(helper.0).unwrap();suppress_helper(normal.0).unwrap();
        let s=style(helper.0,-20).unwrap();assert_eq!(s&0x40080,0x80);
        assert_eq!(style(normal.0,-20).unwrap(),normal_style);
        assert_eq!(unsafe{IsWindowVisible(helper.0)},visibility);
        let guard=OwnedHelperGuard::start();let audit=guard.capture();assert!(audit.inspected<=30);assert_eq!(audit.exposed,0);
    }
    #[test]fn e196_pixel_classes_require_complete_sample(){
        let mut p=Pixels::default();assert_eq!(p.summary(),None);
        for _ in 0..96{assert!(p.add(0xffffff));}
        assert_eq!(p.summary(),Some(PixelSummary{white:100,dark:0,dominant:100}));
        assert_eq!(p.summary().unwrap().class(),1);assert!(!p.add(0));
        let mut p=Pixels::default();assert!(!p.add(u32::MAX));
        for _ in 0..96{assert!(p.add(0));}assert_eq!(p.summary().unwrap().class(),2);
        let mut p=Pixels::default();for i in 0..96{assert!(p.add(if i%2==0{0}else{0xffffff}));}
        assert_eq!(p.summary().unwrap(),PixelSummary{white:50,dark:50,dominant:50});
        assert_eq!(p.summary().unwrap().class(),3);
    }
    #[test]fn synthetic_native_embed_checks_exact_class_and_parent(){
        let instance=unsafe{GetModuleHandleW(ptr::null())};
        let class=wide(HOST_CLASS);
        let wc=WndClass{style:0,proc:Some(proc),cls_extra:0,wnd_extra:0,instance,icon:ptr::null_mut(),
            cursor:ptr::null_mut(),background:ptr::null_mut(),menu:ptr::null(),class:class.as_ptr()};
        assert_ne!(unsafe{RegisterClassW(&wc)},0);
        let create=|class:&[u16],title:&str|{
            let w=unsafe{CreateWindowExW(0,class.as_ptr(),wide(title).as_ptr(),0x00cf0000,0,0,320,240,
                ptr::null_mut(),ptr::null_mut(),instance,ptr::null_mut())};
            assert!(!w.is_null());Window(w)
        };
        let parent=create(&wide("STATIC"),"Synthetic parent");
        let host=create(&class,HOST_TITLE);
        let owner=std::process::id();let birth=process_birth(owner).unwrap();
        let mut found=HostWindow::find(owner,birth).unwrap();
        assert_eq!(found.window,host.0 as usize);
        assert!(HostWindow::find(owner,birth-1).is_err());
        assert!(found.embed(0,200,150).is_err());
        assert_eq!(found.visual_probe(0,parent.0 as usize),VisualProbe::OccludedOrUnavailable);
        found.embed(parent.0 as usize,200,150).unwrap();
        assert_eq!(unsafe{GetParent(host.0)},parent.0);
        assert_ne!(style(host.0,-16).unwrap()&WS_CHILD,0);
        found.protect().unwrap();found.presentation_sync().unwrap();
        assert_eq!(found.presentation_status().unwrap(),3);
        found.hide().unwrap();assert_eq!(unsafe{IsWindowVisible(host.0)},0);
    }
}
