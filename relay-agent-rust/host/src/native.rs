//! Native Win32 + WebView2 COM host port, no CLR.
//! Compile/test candidate only until real Windows/WMS integration is verified.
use crate::policy::*;
use std::{cell::RefCell,fs,io::{Read,Write},path::{Path,PathBuf},os::windows::{ffi::OsStrExt,process::CommandExt},time::{SystemTime,UNIX_EPOCH,Duration,Instant}};
use webview2_com::{Microsoft::Web::WebView2::Win32::*,*};
use windows::{core::{self,Interface,PCWSTR,PWSTR,w},Win32::{
    Foundation::{HINSTANCE,HWND,LPARAM,LRESULT,RECT,WPARAM,E_FAIL},
    Graphics::Gdi::{InvalidateRect,UpdateWindow},
    System::{Com::{CoInitializeEx,CoUninitialize,COINIT_APARTMENTTHREADED},
        LibraryLoader::GetModuleHandleW,SystemInformation::GetSystemTime},
    UI::{Input::KeyboardAndMouse::{EnableWindow,SetFocus},WindowsAndMessaging::*},
}};
type Result<T>=core::Result<T>;
fn fail()->core::Error{core::Error::from(E_FAIL)}
fn wide(s:&str)->Vec<u16>{s.encode_utf16().chain(std::iter::once(0)).collect()}
fn wide_path(p:&Path)->Vec<u16>{p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()}
fn text_from(get:impl FnOnce(*mut PWSTR)->Result<()>)->Result<String>{
    let mut text=PWSTR::null();get(&mut text)?;
    Ok(CoTaskMemPWSTR::from(text).to_string())
}
pub fn log_event(event:&'static str){
    let Some(base)=std::env::var_os("LOCALAPPDATA") else{return;};
    let folder=PathBuf::from(base).join(LOCAL_ROOT).join("Logs");
    let _=fs::create_dir_all(&folder);
    if let Ok(mut f)=fs::OpenOptions::new().create(true).append(true).open(folder.join("webview2-host.log")){
        let ms=SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let _=writeln!(f,"{ms} {event}");
    }
}
struct Container(HWND);
impl Drop for Container{fn drop(&mut self){unsafe{let _=DestroyWindow(self.0);}}}
struct View{
    id:usize,parent:Container,controller:ICoreWebView2Controller,core:ICoreWebView2,
}
impl Drop for View{
    fn drop(&mut self){unsafe{let _=self.controller.Close();}}
}
struct Pending{args:ICoreWebView2NewWindowRequestedEventArgs,deferral:ICoreWebView2Deferral}
impl Drop for Pending{
    fn drop(&mut self){unsafe{let _=self.args.SetHandled(true);let _=self.deferral.Complete();}}
}
#[derive(Clone,Copy,PartialEq,Eq)]
enum Kind{Main,Child,Sku}
struct State{
    hwnd:HWND,options:Options,environment:Option<ICoreWebView2Environment>,
    main:Option<View>,children:Vec<View>,sku:Option<View>,active:usize,next_id:usize,sku_epoch:usize,
    protected:bool,allow_exit:bool,closing:bool,sync_queued:bool,status:i32,exit_code:i32,
}
impl State{
    fn active(&self)->Option<&View>{
        self.main.as_ref().filter(|v|v.id==self.active)
            .or_else(||self.children.iter().find(|v|v.id==self.active))
    }
}
thread_local!{static STATE:RefCell<Option<State>>=const{RefCell::new(None)};}
fn state<T>(f:impl FnOnce(&mut State)->T)->Option<T>{
    STATE.with(|cell|cell.try_borrow_mut().ok().and_then(|mut s|s.as_mut().map(f)))
}
fn rect(hwnd:HWND)->Result<RECT>{let mut r=RECT::default();unsafe{GetClientRect(hwnd,&mut r)?;}Ok(r)}
fn make_parent(hwnd:HWND)->Result<Container>{
    let module=unsafe{GetModuleHandleW(None)?};
    let child=unsafe{CreateWindowExW(Default::default(),w!("STATIC"),w!(""),
        WS_CHILD|WS_CLIPCHILDREN|WS_CLIPSIBLINGS,0,0,1,1,Some(hwnd),None,Some(HINSTANCE(module.0)),None)?};
    Ok(Container(child))
}
fn apply_shield(){
    let _=state(|s|{
        let title=if s.protected{"SUPRA Confirm PickList · Agent [CHỈ XEM]"}else{"SUPRA Confirm PickList · Agent [CHO PHÉP THAO TÁC]"};
        unsafe{
            if s.protected{let _=SetFocus(Some(s.hwnd));}
            for v in s.main.iter().chain(s.children.iter()){let _=EnableWindow(v.parent.0,!s.protected);}
            let title=wide(title);let _=SetWindowTextW(s.hwnd,PCWSTR(title.as_ptr()));
        }
    });
}
fn queue_sync(){
    let _=state(|s|{
        if s.closing||s.sync_queued{return;}
        s.sync_queued=true;s.status=1;
        if unsafe{PostMessageW(Some(s.hwnd),SYNC_QUEUED,WPARAM(0),LPARAM(0))}.is_err(){
            s.sync_queued=false;s.status=7;
        }
    });
}
fn sync_presentation(){
    let _=state(|s|{
        s.sync_queued=false;
        s.status=if s.closing||!unsafe{IsWindowVisible(s.hwnd)}.as_bool(){2}
        else if let Some(view)=s.active(){
            if !unsafe{IsWindowVisible(view.parent.0)}.as_bool(){4}
            else{match rect(s.hwnd){
                Ok(r) if r.right-r.left>=2&&r.bottom-r.top>=2=>{
                    let w=r.right-r.left;let h=r.bottom-r.top;
                    let result=(||->Result<()>{
                        unsafe{
                            SetWindowPos(view.parent.0,None,0,0,w,h,SWP_NOACTIVATE|SWP_NOZORDER)?;
                            view.controller.SetBounds(RECT{left:0,top:0,right:w,bottom:h-1})?;
                            view.controller.SetBounds(RECT{left:0,top:0,right:w,bottom:h})?;
                            view.controller.NotifyParentWindowPositionChanged()?;
                            let _=InvalidateRect(Some(view.parent.0),None,true);
                        }
                        Ok(())
                    })();
                    if result.is_ok(){6}else{7}
                }
                Ok(_)=>5,Err(_)=>7,
            }}
        }else{3};
    });
}
fn close_with(code:i32){
    let hwnd=state(|s|{s.allow_exit=true;s.exit_code=code;s.hwnd});
    if let Some(hwnd)=hwnd{unsafe{let _=PostMessageW(Some(hwnd),WM_CLOSE,WPARAM(0),LPARAM(0));}}
}
fn renderer_failed(kind:Kind,id:usize){
    // A queued COM callback can arrive after replacement or disposal.
    // Only a live owned renderer may close the active Confirm host.
    if !state(|s|!s.closing&&live_renderer(id,kind==Kind::Sku,s.main.as_ref().map(|v|v.id),
        s.children.iter().map(|v|v.id),s.sku.as_ref().map(|v|v.id))).unwrap_or(false){return;}
    if kind==Kind::Sku{
        let removed=state(|s|if s.sku.as_ref().is_some_and(|v|v.id==id){s.sku.take()}else{None}).flatten();
        drop(removed);
        log_event("SKU_SIDE_RENDERER_FAILED");
    }else{
        log_event("CONFIRM_RENDERER_FAILED");
        close_with(3);
    }
}
fn on_new_window(args:ICoreWebView2NewWindowRequestedEventArgs)->Result<()>{
    unsafe{args.SetHandled(true)?;}
    if state(|s|s.options.offline_smoke).unwrap_or(true){return Ok(());}
    let uri=text_from(|p|unsafe{args.Uri(p)})?;
    let kind=match popup(&uri){Popup::Deny=>return Ok(()),Popup::SkuSide=>Kind::Sku,Popup::Normal=>Kind::Child};
    let deferral=unsafe{args.GetDeferral()?};
    begin_view(kind,Some(Pending{args,deferral}));
    Ok(())
}
fn download_path(profile:&Path)->Result<PathBuf>{
    let dir=profile.parent().ok_or_else(fail)?.join("D167SkuDownloads");
    fs::create_dir_all(&dir).map_err(|_|fail())?;
    // Never follow a redirected download directory outside the owned v2 browser root.
    let dir=dir.canonicalize().map_err(|_|fail())?;
    let root=profile.parent().ok_or_else(fail)?.canonicalize().map_err(|_|fail())?;
    if dir.parent()!=Some(root.as_path()){return Err(fail());}
    let t=unsafe{GetSystemTime()};
    let name=format!("D167_BIN_INVENTORY_{:04}{:02}{:02}_{:02}{:02}{:02}_{:03}.xlsx",
        t.wYear,t.wMonth,t.wDay,t.wHour,t.wMinute,t.wSecond,t.wMilliseconds);
    Ok(dir.join(name))
}
fn on_download(args:ICoreWebView2DownloadStartingEventArgs)->Result<()>{
    // Default cancel before inspecting. Only an approved XLSX is released.
    unsafe{args.SetCancel(true)?;}
    let op=unsafe{args.DownloadOperation()?};
    let uri=text_from(|p|unsafe{op.Uri(p)})?;
    let path=text_from(|p|unsafe{args.ResultFilePath(p)})?;
    let name=Path::new(&path).file_name().and_then(|n|n.to_str()).unwrap_or("");
    if !permitted_download(&uri,name){return Ok(());}
    let profile=state(|s|s.options.profile.clone()).ok_or_else(fail)?;
    let target=download_path(&profile)?;
    let target=wide_path(&target);
    unsafe{args.SetResultFilePath(PCWSTR(target.as_ptr()))?;args.SetCancel(false)?;}
    Ok(())
}
fn configure(view:&View,kind:Kind)->Result<()>{
    let mut token=0;
    let smoke=state(|s|s.options.offline_smoke).ok_or_else(fail)?;
    unsafe{
        let settings=view.core.Settings()?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        let extended=settings.cast::<ICoreWebView2Settings4>()?;
        extended.SetIsPasswordAutosaveEnabled(!smoke)?;
        extended.SetIsGeneralAutofillEnabled(!smoke)?;
        if smoke{
            // Never navigate outside the blank document during offline smoke,
            // even if a local input or debugger attempts to navigate.
            view.core.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(|_,args|{
                if let Some(args)=args{
                    let uri=text_from(|p|args.Uri(p)).unwrap_or_default();
                    if uri!="about:blank"{args.SetCancel(true)?;}
                }Ok(())
            })),&mut token)?;
        }
        view.core.add_NewWindowRequested(&NewWindowRequestedEventHandler::create(Box::new(|_,args|{
            if let Some(args)=args{let _=on_new_window(args);}Ok(())
        })),&mut token)?;
        let id=view.id;
        view.core.add_ProcessFailed(&ProcessFailedEventHandler::create(Box::new(move |_,_|{
            if let Some(hwnd)=state(|s|s.hwnd){
                let _=PostMessageW(Some(hwnd),VIEW_FAILED,WPARAM(id),LPARAM(if kind==Kind::Sku{1}else{0}));
            }
            Ok(())
        })),&mut token)?;
        view.controller.add_AcceleratorKeyPressed(&AcceleratorKeyPressedEventHandler::create(Box::new(move |_,args|{
            if kind!=Kind::Sku&&state(|s|s.protected).unwrap_or(true){
                if let Some(args)=args{args.SetHandled(true)?;}
            }Ok(())
        })),&mut token)?;
        if kind==Kind::Sku{
            let downloads=view.core.cast::<ICoreWebView2_4>()?;
            downloads.add_DownloadStarting(&DownloadStartingEventHandler::create(Box::new(|_,args|{
                if let Some(args)=args{if on_download(args.clone()).is_err(){let _=args.SetCancel(true);}}Ok(())
            })),&mut token)?;
        }
        view.controller.SetBounds(RECT{left:0,top:0,right:1,bottom:1})?;
        view.controller.SetIsVisible(false)?;
    }
    Ok(())
}
fn finish_view(view:View,kind:Kind,epoch:usize,pending:Option<Pending>)->Result<()>{
    configure(&view,kind)?;
    let current=state(|s|!s.closing&&(kind!=Kind::Sku||s.sku_epoch==epoch)).unwrap_or(false);
    if !current{return Err(fail());}
    if let Some(p)=pending.as_ref(){unsafe{p.args.SetNewWindow(&view.core)?;}}
    // A failed new controller must never leave the previous Confirm tab
    // hidden. Activate the renderer successfully before committing ownership.
    if kind!=Kind::Sku{unsafe{view.controller.SetIsVisible(true)?;}}
    let mut retired=Vec::new();
    let main_url=state(|s|{
        if kind==Kind::Sku{
            if let Some(old)=s.sku.replace(view){retired.push(old);}
            return None;
        }
        if let Some(active)=s.active(){
            unsafe{let _=active.controller.SetIsVisible(false);let _=ShowWindow(active.parent.0,SW_HIDE);}
        }
        let _=unsafe{EnableWindow(view.parent.0,!s.protected)};
        let _=unsafe{ShowWindow(view.parent.0,SW_SHOWNA)};
        s.active=view.id;
        if kind==Kind::Main{
            s.main=Some(view);
            Some(s.options.url.clone())
        }else{
            s.children.push(view);
            while s.children.len()>2{retired.push(s.children.remove(0));}
            None
        }
    }).ok_or_else(fail)?;
    drop(retired);
    drop(pending); // complete genuine opener deferral after the target exists
    if let Some(url)=main_url{
        let core=state(|s|s.main.as_ref().map(|v|v.core.clone())).flatten().ok_or_else(fail)?;
        let url=wide(&url);unsafe{core.Navigate(PCWSTR(url.as_ptr()))?;}
    }
    // SKU side view must not alter Confirm focus or presentation.
    if kind!=Kind::Sku{apply_shield();queue_sync();}
    Ok(())
}
fn begin_view(kind:Kind,pending:Option<Pending>){
    let info=state(|s|{
        let environment=s.environment.clone()?;
        if s.closing{return None;}
        s.next_id+=1;
        let retired=if kind==Kind::Sku{s.sku_epoch+=1;s.sku.take()}else{None};
        Some((s.hwnd,environment,s.next_id,s.sku_epoch,retired))
    }).flatten();
    let Some((hwnd,environment,id,epoch,retired))=info else{return;};
    drop(retired);
    let parent=match make_parent(hwnd){Ok(p)=>p,Err(_)=>{if kind==Kind::Main{close_with(2);}return;}};
    let child=parent.0;
    let handler=CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |hr,controller|{
        let result=(||->Result<()>{
            hr?;
            let controller=controller.ok_or_else(fail)?;
            let core=unsafe{controller.CoreWebView2()?};
            finish_view(View{id,parent,controller,core},kind,epoch,pending)
        })();
        if result.is_err(){
            log_event("CONTROLLER_INIT_FAILED");
            if kind==Kind::Main{close_with(2);}
        }
        Ok(())
    }));
    if unsafe{environment.CreateCoreWebView2Controller(child,&handler)}.is_err(){
        if kind==Kind::Main{close_with(2);}
    }
}
unsafe extern "system" fn wndproc(hwnd:HWND,msg:u32,w:WPARAM,l:LPARAM)->LRESULT{
    match msg{
        SUPERVISOR_CLOSED=>{close_with(0);LRESULT(0)}
        INPUT_SHIELD=>{
            if state(|s|{
                if s.options.offline_smoke&&w.0==0{return false;}
                s.protected=w.0!=0;true
            })!=Some(true){return LRESULT(0);}
            apply_shield();LRESULT(1)
        }
        CLOSE_SKU_SIDE=>{
            if let Some(retired)=state(|s|{s.sku_epoch=s.sku_epoch.wrapping_add(1);s.sku.take()}){
                drop(retired);LRESULT(1)
            }else{LRESULT(0)}
        }
        PRESENTATION_SYNC=>{queue_sync();LRESULT(1)}
        PRESENTATION_STATUS=>LRESULT(state(|s|s.status as isize).unwrap_or(0)),
        SYNC_QUEUED=>{sync_presentation();LRESULT(0)}
        VIEW_FAILED=>{renderer_failed(if l.0==1{Kind::Sku}else{Kind::Main},w.0);LRESULT(0)}
        WM_CLOSE=>{
            if state(|s|s.protected&&!s.allow_exit).unwrap_or(false){return LRESULT(0);}
            let views=state(|s|{
                s.closing=true;
                (s.main.take(),std::mem::take(&mut s.children),s.sku.take())
            });
            drop(views);
            let _=DestroyWindow(hwnd);LRESULT(0)
        }
        WM_DESTROY=>{PostQuitMessage(state(|s|s.exit_code).unwrap_or(0));LRESULT(0)}
        WM_SIZE|WM_WINDOWPOSCHANGED=>{
            let result=DefWindowProcW(hwnd,msg,w,l);queue_sync();result
        }
        _=>DefWindowProcW(hwnd,msg,w,l),
    }
}
struct Com;
impl Drop for Com{fn drop(&mut self){unsafe{CoUninitialize();}}}
fn runtime_permissions(runtime:&Path){
    // v195 grants RX for app containers only. Canonical v2 root has already
    // been verified, so this never targets the original v195 runtime.
    for sid in ["*S-1-15-2-2:(OI)(CI)(RX)","*S-1-15-2-1:(OI)(CI)(RX)"]{
        if let Ok(mut child)=std::process::Command::new("icacls.exe").arg(runtime)
            .args(["/grant",sid]).creation_flags(0x08000000)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn(){
            let start=Instant::now();
            while start.elapsed()<Duration::from_secs(5){
                match child.try_wait(){Ok(Some(_))|Err(_)=>break,Ok(None)=>std::thread::sleep(Duration::from_millis(50))}
            }
        }
    }
}
fn resolve_before_create(path:&Path)->Result<PathBuf>{
    let mut existing=path;
    let mut suffix=Vec::new();
    loop{
        match existing.canonicalize(){
            Ok(mut resolved)=>{
                for leaf in suffix.iter().rev(){resolved.push(leaf);}
                return Ok(resolved);
            }
            Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{
                suffix.push(existing.file_name().ok_or_else(fail)?.to_os_string());
                existing=existing.parent().ok_or_else(fail)?;
            }
            Err(_)=>return Err(fail()),
        }
    }
}
fn prepare(mut options:Options)->Result<Options>{
    if !cfg!(target_pointer_width="64"){return Err(fail());}
    let runtime=options.runtime.canonicalize().map_err(|_|fail())?;
    if !isolated_runtime(&runtime)||!runtime.join("msedgewebview2.exe").is_file(){return Err(fail());}
    if options.offline_smoke{
        let base=PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or_else(fail)?).canonicalize().map_err(|_|fail())?;
        let root=base.join(LOCAL_ROOT);
        let expected=root.join("ConfirmBrowser").join(PROFILE_LEAF);
        let moved_root=base.join("storage-target").join(LOCAL_ROOT).join("ConfirmBrowser");
        let moved=moved_root.join(PROFILE_LEAF);
        let actual=resolve_before_create(&options.profile)?;
        if !smoke_root(&base)||runtime!=root.join("Runtime"){return Err(fail());}
        if actual==expected{
            if fs::symlink_metadata(&expected).is_ok(){return Err(fail());}
        }else if actual==moved{
            // Only the predetermined disposable migrated fixture is allowed.
            // Not an arbitrary existing real user profile or a WMS URL.
            let config=root.join("Data").join("browser-storage-root.txt");
            let configured=fs::read_to_string(&config).map_err(|_|fail())?;
            if Path::new(configured.trim())!=moved_root.as_path()||
                fs::read(moved_root.join(".supra-rust-browser-root")).map_err(|_|fail())?!=b"SUPRA_RUST_V2_BROWSER_ROOT\n"||
                fs::read(moved_root.join("synthetic-storage-smoke.txt")).map_err(|_|fail())?!=b"offline-migration-fixture"||
                !expected.is_dir(){return Err(fail());}
            if !moved.is_dir(){
                if fs::symlink_metadata(&moved).is_ok()||fs::read(moved_root.join("synthetic-reset-smoke.txt")).map_err(|_|fail())?!=b"offline-reset-fixture"{return Err(fail());}
            }
        }else{return Err(fail());}
    }
    // Validate the canonical existing ancestor and uncreated suffix before
    // any mkdir, then verify the actual final path again.
    if !isolated_profile(&resolve_before_create(&options.profile)?){return Err(fail());}
    fs::create_dir_all(&options.profile).map_err(|_|fail())?;
    let profile=options.profile.canonicalize().map_err(|_|fail())?;
    if !isolated_profile(&profile){return Err(fail());}
    options.runtime=runtime;options.profile=profile;Ok(options)
}
fn environment_matches_profile(env:&ICoreWebView2Environment)->bool{
    let result=(||->Result<bool>{
        let extended=env.cast::<ICoreWebView2Environment7>()?;
        let folder=text_from(|p|unsafe{extended.UserDataFolder(p)})?;
        let actual=PathBuf::from(folder).canonicalize().map_err(|_|fail())?;
        let expected=state(|s|s.options.profile.clone()).ok_or_else(fail)?;
        Ok(isolated_profile(&actual)&&actual==expected)
    })();
    result.unwrap_or(false)
}
pub fn run()->Result<i32>{
    // Loader environment overrides can otherwise replace the fixed runtime,
    // profile or loopback CDP arguments. Never launch under those overrides.
    for key in ["WEBVIEW2_BROWSER_EXECUTABLE_FOLDER","WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS","WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
        "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER"]{
        if std::env::var_os(key).is_some_and(|v|!v.is_empty()){return Err(fail());}
    }
    let options=Options::parse(std::env::args().skip(1)).map_err(|_|fail())?;
    read_start(std::io::stdin()).map_err(|_|fail())?;
    let options=prepare(options)?;
    runtime_permissions(&options.runtime);
    unsafe{CoInitializeEx(None,COINIT_APARTMENTTHREADED).ok()?;}
    let _com=Com;
    let instance=HINSTANCE(unsafe{GetModuleHandleW(None)?}.0);
    let class=WNDCLASSW{lpfnWndProc:Some(wndproc),hInstance:instance,
        lpszClassName:w!("SupraInventoryRustV2WebView2Host"),..Default::default()};
    if unsafe{RegisterClassW(&class)}==0{return Err(fail());}
    let hwnd=unsafe{CreateWindowExW(WS_EX_TOOLWINDOW,w!("SupraInventoryRustV2WebView2Host"),
        w!("SUPRA Confirm PickList · Agent"),WS_OVERLAPPEDWINDOW|WS_CLIPCHILDREN,
        (GetSystemMetrics(SM_CXSCREEN)-1360)/2,(GetSystemMetrics(SM_CYSCREEN)-900)/2,
        1360,900,None,None,Some(instance),None)?};
    let runtime=wide_path(&options.runtime);let profile=wide_path(&options.profile);
    let port=options.debug_port;
    STATE.with(|s|*s.borrow_mut()=Some(State{hwnd,options,environment:None,main:None,children:vec![],sku:None,
        active:0,next_id:0,sku_epoch:0,protected:true,allow_exit:false,closing:false,sync_queued:false,status:0,exit_code:0}));
    apply_shield();
    // One blocking read, no polling. Any EOF or extra byte closes this Host.
    let hwnd_value=hwnd.0 as usize;
    if std::thread::Builder::new().name("host-supervisor".into()).spawn(move||{
        let mut byte=[0u8;1];let _=std::io::stdin().read(&mut byte);
        let hwnd=HWND(hwnd_value as *mut std::ffi::c_void);
        unsafe{let _=PostMessageW(Some(hwnd),SUPERVISOR_CLOSED,WPARAM(0),LPARAM(0));}
    }).is_err(){close_with(2);return Err(fail());}
    unsafe{let _=ShowWindow(hwnd,SW_SHOW);let _=UpdateWindow(hwnd);}
    let env_options:ICoreWebView2EnvironmentOptions=CoreWebView2EnvironmentOptions::default().into();
    let smoke=state(|s|s.options.offline_smoke).unwrap_or(false);
    let suffix=if smoke{" --disable-background-networking --disable-sync --disable-component-update --no-first-run"}else{""};
    let arguments=wide(&format!("--remote-debugging-address=127.0.0.1 --remote-debugging-port={port}{suffix}"));
    unsafe{env_options.SetAdditionalBrowserArguments(PCWSTR(arguments.as_ptr()))?;}
    let handler=CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(|hr,env|{
        if hr.is_err()||!env.as_ref().is_some_and(environment_matches_profile){
            log_event("ENV_INIT_OR_PROFILE_FAILED");close_with(2);return Ok(());
        }
        state(|s|s.environment=env);
        begin_view(Kind::Main,None);Ok(())
    }));
    if unsafe{CreateCoreWebView2EnvironmentWithOptions(PCWSTR(runtime.as_ptr()),PCWSTR(profile.as_ptr()),&env_options,&handler)}.is_err(){
        close_with(2);
    }
    let mut msg=MSG::default();
    let code=loop{
        match unsafe{GetMessageW(&mut msg,None,0,0)}.0{
            -1=>break 2,0=>break msg.wParam.0 as i32,
            _=>unsafe{let _=TranslateMessage(&msg);DispatchMessageW(&msg);}
        }
    };
    let leftover=STATE.with(|s|s.borrow_mut().take());drop(leftover);
    Ok(code)
}
