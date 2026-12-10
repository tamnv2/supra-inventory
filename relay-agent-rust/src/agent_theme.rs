//! Native E036/E038 presentation, source-pinned Sample 2 palette.
//! The mode is per-installation; AUTO follows Vietnam 06:00/18:00.
//! No provider, WMS, extra process or business authorization changes.
use super::{H,Rect,wide,read_text,GetClientRect,GetDpiForWindow,GetClassNameW,GetWindowThreadProcessId,SendMessageW,SetTimer,KillTimer,IsWindowVisible};
use std::{cell::{Cell,RefCell},path::Path,ptr};
pub(super) const TIMER:usize=202;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(super) enum Choice{Light,Auto,Dark}
impl Choice{
    pub(super) fn index(self)->usize{match self{Self::Light=>0,Self::Auto=>1,Self::Dark=>2}}
    fn text(self)->&'static str{match self{Self::Light=>"LIGHT",Self::Auto=>"AUTO",Self::Dark=>"DARK"}}
    fn parse(s:&str)->Self{if s.trim().eq_ignore_ascii_case("LIGHT"){Self::Light}else if s.trim().eq_ignore_ascii_case("DARK"){Self::Dark}else{Self::Auto}}
    fn dark_at(self,ms:i64)->bool{match self{Self::Light=>false,Self::Dark=>true,Self::Auto=>{let hour=(ms.div_euclid(3_600_000)+7).rem_euclid(24);!(6..18).contains(&hour)}}}
}
const fn rgb(r:u32,g:u32,b:u32)->u32{r|(g<<8)|(b<<16)}
#[derive(Clone,Copy)]
pub(super) struct Palette{pub window:u32,pub sidebar:u32,pub card:u32,pub input:u32,pub text:u32,pub muted:u32,pub border:u32,pub header:u32,pub row:u32,pub alternate:u32,pub selection:u32,pub accent:u32,pub disabled:u32,pub disabled_text:u32,pub surface:u32,pub success:u32}
fn colors(dark:bool)->Palette{if dark{
    Palette{window:rgb(14,23,38),sidebar:rgb(16,30,48),card:rgb(25,39,58),input:rgb(27,44,65),text:rgb(228,236,247),muted:rgb(155,173,194),border:rgb(52,68,90),header:rgb(34,53,77),row:rgb(25,39,58),alternate:rgb(20,34,54),selection:rgb(24,48,76),accent:rgb(0,142,136),disabled:rgb(27,44,65),disabled_text:rgb(123,140,160),surface:rgb(20,34,54),success:rgb(76,211,168)}
}else{
    Palette{window:rgb(247,249,252),sidebar:rgb(254,254,254),card:rgb(255,255,255),input:rgb(255,255,255),text:rgb(37,56,80),muted:rgb(101,119,141),border:rgb(220,229,238),header:rgb(237,242,248),row:rgb(255,255,255),alternate:rgb(247,249,252),selection:rgb(237,244,255),accent:rgb(0,142,136),disabled:rgb(237,242,248),disabled_text:rgb(136,150,167),surface:rgb(237,243,249),success:rgb(18,130,103)}
}}
#[link(name="gdi32")]
extern "system"{
    fn CreateSolidBrush(color:u32)->H;
    fn CreatePen(style:i32,width:i32,color:u32)->H;
    fn Ellipse(dc:H,left:i32,top:i32,right:i32,bottom:i32)->i32;
    fn Rectangle(dc:H,left:i32,top:i32,right:i32,bottom:i32)->i32;
    fn Polygon(dc:H,points:*const super::Point,count:i32)->i32;
    fn MoveToEx(dc:H,x:i32,y:i32,old:*mut super::Point)->i32;
    fn LineTo(dc:H,x:i32,y:i32)->i32;
    fn DeleteObject(object:H)->i32;
    fn SetTextColor(dc:H,color:u32)->u32;
    fn SetBkColor(dc:H,color:u32)->u32;
    fn SetBkMode(dc:H,mode:i32)->i32;
    fn SelectObject(dc:H,object:H)->H;
    fn GetStockObject(index:i32)->H;
    fn CreateFontW(height:i32,width:i32,escapement:i32,orientation:i32,weight:i32,italic:u32,underline:u32,strike:u32,charset:u32,out_precision:u32,clip_precision:u32,quality:u32,pitch:u32,face:*const u16)->H;
}
#[link(name="user32")]
extern "system"{
    fn FillRect(dc:H,r:*const Rect,brush:H)->i32;
    fn GetDC(hwnd:H)->H;
    fn ReleaseDC(hwnd:H,dc:H)->i32;
    fn GetDlgCtrlID(hwnd:H)->i32;
    fn FrameRect(dc:H,r:*const Rect,brush:H)->i32;
    fn DrawFocusRect(dc:H,r:*const Rect)->i32;
    fn DrawTextW(dc:H,text:*const u16,count:i32,r:*mut Rect,flags:u32)->i32;
    fn InvalidateRect(hwnd:H,r:*const Rect,erase:i32)->i32;
    fn EnumChildWindows(parent:H,callback:unsafe extern "system" fn(H,isize)->i32,param:isize)->i32;
    fn EnumThreadWindows(thread:u32,callback:unsafe extern "system" fn(H,isize)->i32,param:isize)->i32;
}
#[link(name="kernel32")]
extern "system"{fn GetCurrentThreadId()->u32;}
#[link(name="dwmapi")]
extern "system"{fn DwmSetWindowAttribute(hwnd:H,attribute:u32,data:*const i32,size:u32)->i32;}
#[link(name="uxtheme")]
extern "system"{fn SetWindowTheme(hwnd:H,application:*const u16,id:*const u16)->i32;}
struct Brushes{window:H,sidebar:H,input:H,card:H,border:H,accent:H,disabled:H,selection:H,surface:H,roster_notice:H}
fn roster_notice_colors()->(u32,u32){if DARK.with(Cell::get){(rgb(41,73,99),rgb(235,244,253))}else{(rgb(218,236,246),rgb(26,52,75))}}
impl Brushes{
    fn new(p:Palette)->Self{unsafe{Self{window:CreateSolidBrush(p.window),sidebar:CreateSolidBrush(p.sidebar),input:CreateSolidBrush(p.input),card:CreateSolidBrush(p.card),border:CreateSolidBrush(p.border),accent:CreateSolidBrush(p.accent),disabled:CreateSolidBrush(p.disabled),selection:CreateSolidBrush(p.selection),surface:CreateSolidBrush(p.surface),roster_notice:CreateSolidBrush(roster_notice_colors().0)}}}
}
impl Drop for Brushes{fn drop(&mut self){for h in [self.window,self.sidebar,self.input,self.card,self.border,self.accent,self.disabled,self.selection,self.surface,self.roster_notice]{if !h.is_null(){unsafe{DeleteObject(h);}}}}}
thread_local!{
    static MODE:Cell<Choice>=const{Cell::new(Choice::Auto)};
    static DARK:Cell<bool>=const{Cell::new(false)};
    static BRUSHES:RefCell<Option<Brushes>>=const{RefCell::new(None)};
    static SELECTED:Cell<[usize;2]>=const{Cell::new([0,0])};
    static FONTS:RefCell<Vec<(u32,usize)>>=const{RefCell::new(Vec::new())};
}
pub(super) fn palette()->Palette{colors(DARK.with(Cell::get))}
pub(super) fn is_dark()->bool{DARK.with(Cell::get)}
fn brush(f:impl FnOnce(&Brushes)->H)->H{
    BRUSHES.with(|b|{let mut b=b.borrow_mut();let value=f(b.get_or_insert_with(||Brushes::new(palette())));if value.is_null(){unsafe{GetStockObject(0)}}else{value}})
}
pub(super) fn choice()->Choice{MODE.with(Cell::get)}
pub(super) fn load(base:&Path){
    let path=super::LocalPaths::from_local_app_data(base).map(|p|p.data.join("theme-choice.txt"));
    let value=path.and_then(|p|{use std::io::Read;let mut s=String::new();std::fs::File::open(p).ok()?.take(33).read_to_string(&mut s).ok()?;Some(s)}).filter(|s|s.len()<=32).map(|s|Choice::parse(&s)).unwrap_or(Choice::Auto);
    MODE.with(|c|c.set(value));update_palette();
}
pub(super) fn choose(hwnd:H,value:Choice)->std::io::Result<()>{
    let base=std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from).and_then(|p|super::LocalPaths::from_local_app_data(&p)).ok_or_else(||std::io::Error::other("THEME_PATH"))?;
    supra_agent_core::windows_session::save_theme_choice(&base.data,value.text())?;
    MODE.with(|c|c.set(value));refresh(hwnd);visible(hwnd,unsafe{IsWindowVisible(hwnd)!=0});Ok(())
}
fn update_palette()->bool{
    let dark=choice().dark_at(supra_agent_core::usage_guard::now_ms());
    if DARK.with(|d|d.replace(dark))==dark{return false;}
    BRUSHES.with(|b|*b.borrow_mut()=None);true
}
pub(super) fn visible(hwnd:H,shown:bool){
    unsafe{KillTimer(hwnd,TIMER);}
    if shown{refresh(hwnd);if choice()==Choice::Auto{unsafe{SetTimer(hwnd,TIMER,60_000,0);}}}
}
pub(super) fn refresh(hwnd:H){if update_palette(){apply_all(hwnd);}}
pub(super) fn select(nav:H,mode:H){
    let next=[nav as usize,mode as usize];
    let old=SELECTED.with(|s|s.replace(next));
    if old!=next{for h in old.into_iter().chain(next){if h!=0{unsafe{InvalidateRect(h as H,ptr::null(),0);}}}}
}
pub(super) fn font(hwnd:H)->H{
    let dpi=unsafe{GetDpiForWindow(hwnd)}.max(96);
    FONTS.with(|f|{
        let mut f=f.borrow_mut();
        if let Some((_,h))=f.iter().find(|(d,_)|*d==dpi){return *h as H;}
        let h=unsafe{CreateFontW(-(13*dpi as i32/96),0,0,0,400,0,0,0,1,0,0,5,0,wide("Segoe UI").as_ptr())};
        if h.is_null(){unsafe{GetStockObject(17)}}else{f.push((dpi,h as usize));h}
    })
}
// Native GDI measurement using the same per-DPI font as rendering.
pub(super) fn measure_label(hwnd:H,width:i32,wrap:bool)->(i32,i32){
    unsafe{
        let dc=GetDC(hwnd);if dc.is_null(){return (0,0);}
        let old=SelectObject(dc,font(hwnd));
        let text=wide(&read_text(hwnd,2048));
        let mut rect=Rect{left:0,top:0,right:width.max(1),bottom:0};
        DrawTextW(dc,text.as_ptr(),(text.len()-1) as i32,&mut rect,0x400|0x800|if wrap{0x10}else{0x20});
        if !old.is_null()&&old as isize!=-1{SelectObject(dc,old);}
        ReleaseDC(hwnd,dc);(rect.right-rect.left,rect.bottom-rect.top)
    }
}
pub(super) fn clear(){
    SELECTED.with(|s|s.set([0,0]));
    BRUSHES.with(|b|*b.borrow_mut()=None);
    FONTS.with(|f|for (_,h) in f.borrow_mut().drain(..){unsafe{DeleteObject(h as H);}});
}
fn class(hwnd:H)->String{
    let mut out=[0u16;128];let n=unsafe{GetClassNameW(hwnd,out.as_mut_ptr(),out.len()as i32)};
    String::from_utf16_lossy(&out[..n.max(0)as usize])
}
pub(super) fn sidebar_width(client_width:i32,dpi:u32)->i32{
    let width=client_width*96/dpi.max(96)as i32;
    let wanted=if width<920{165}else if width<1340{195}else{225};
    wanted*dpi as i32/96
}
unsafe extern "system" fn apply_child(hwnd:H,_:isize)->i32{
    let mut pid=0;GetWindowThreadProcessId(hwnd,&mut pid);
    if pid!=std::process::id(){return 1;} // Never touch the embedded Host process.
    let p=palette();
    let c=class(hwnd);
    let dark=DARK.with(Cell::get);
    if c=="SysListView32"{
        let mode=wide(if dark{"DarkMode_Explorer"}else{"Explorer"});
        SetWindowTheme(hwnd,mode.as_ptr(),ptr::null());
        SendMessageW(hwnd,0x1001,0,p.row as isize);
        SendMessageW(hwnd,0x1024,0,p.text as isize);
        SendMessageW(hwnd,0x1026,0,p.row as isize);
        let header=SendMessageW(hwnd,0x101f,0,0)as H;
        if !header.is_null(){SetWindowTheme(header,mode.as_ptr(),ptr::null());}
    }else if c=="ComboBox"||c=="COMBOBOX"||c=="Edit"||c=="EDIT"||c=="ListBox"||c=="LISTBOX"{
        let mode=wide(if dark{"DarkMode_Explorer"}else{"Explorer"});SetWindowTheme(hwnd,mode.as_ptr(),ptr::null());
    }
    InvalidateRect(hwnd,ptr::null(),1);1
}
pub(super) fn apply_window(hwnd:H){
    let dark=i32::from(DARK.with(Cell::get));
    unsafe{
        if DwmSetWindowAttribute(hwnd,20,&dark,4)!=0{DwmSetWindowAttribute(hwnd,19,&dark,4);}
        EnumChildWindows(hwnd,apply_child,0);
        InvalidateRect(hwnd,ptr::null(),1);
    }
}
unsafe extern "system" fn apply_top(hwnd:H,_:isize)->i32{
    if class(hwnd).starts_with("SupraInventoryRustV2"){apply_window(hwnd);}1
}
fn apply_all(hwnd:H){apply_window(hwnd);unsafe{EnumThreadWindows(GetCurrentThreadId(),apply_top,0);}}
#[repr(C)]
struct DrawItem{kind:u32,id:u32,item:u32,action:u32,state:u32,hwnd:H,dc:H,rect:Rect,data:usize}
#[repr(C)]
struct MeasureItem{kind:u32,id:u32,item:u32,width:u32,height:u32,data:usize}
#[repr(C)]
struct NotifyHeader{hwnd:H,id:usize,code:i32}
#[repr(C)]
struct CustomDraw{header:NotifyHeader,stage:u32,dc:H,rect:Rect,item:usize,state:u32,data:isize}
#[repr(C)]
struct ListDraw{base:CustomDraw,text:u32,bk:u32,subitem:i32}
fn is_nav(id:u32)->bool{[super::ID_OVERVIEW,super::ID_WEB_TAB,super::ID_MANUAL_TAB,super::ID_SKU_TAB,super::ID_PDA_TAB,super::ID_SHIFT_TAB,super::ID_HISTORY_TAB,super::ID_LOCK_TAB,super::ID_USAGE_TAB,super::ID_PERFORMANCE_TAB].contains(&(id as u16))}
// D173 E079 20px vector icons, drawn only when the native button paints.
fn nav_segments(id:u32)->&'static [(i32,i32,i32,i32)]{
    match id as u16{
        super::ID_OVERVIEW=>&[(1,9,10,2),(10,2,19,9),(4,9,4,19),(4,19,16,19),(16,19,16,9),(9,19,9,14),(9,14,12,14),(12,14,12,19)],
        super::ID_SKU_TAB=>&[(10,1,18,5),(18,5,18,15),(18,15,10,19),(10,19,2,15),(2,15,2,5),(2,5,10,1),(2,5,10,10),(18,5,10,10),(10,10,10,19)],
        super::ID_WEB_TAB=>&[(2,5,18,5),(18,5,18,16),(18,16,2,16),(2,16,2,5),(2,8,18,8),(5,6,6,6)],
        super::ID_PERFORMANCE_TAB=>&[(1,13,4,6),(4,6,10,3),(10,3,16,6),(16,6,19,13),(10,13,16,6),(7,17,13,17)],
        super::ID_USAGE_TAB=>&[(3,18,3,11),(3,11,6,11),(6,11,6,18),(9,18,9,5),(9,5,12,5),(12,5,12,18),(15,18,15,8),(15,8,18,8),(18,8,18,18)],
        _=>&[(4,2,16,2),(16,2,16,18),(16,18,4,18),(4,18,4,2),(7,7,14,7),(7,11,14,11),(7,15,12,15)],
    }
}
unsafe fn draw_nav_glyph(item:&DrawItem,color:u32){
    let dpi=GetDpiForWindow(item.hwnd).max(96)as i32;let scale=|n:i32|n*dpi/96;
    let x=item.rect.left+scale(10);let y=(item.rect.top+item.rect.bottom-scale(20))/2;
    let pen=CreatePen(0,scale(2).max(1),color);if pen.is_null(){return;}
    let prior=SelectObject(item.dc,pen);
    if !prior.is_null()&&prior as isize!=-1{
        for &(x1,y1,x2,y2) in nav_segments(item.id){MoveToEx(item.dc,x+scale(x1),y+scale(y1),ptr::null_mut());LineTo(item.dc,x+scale(x2),y+scale(y2));}
        SelectObject(item.dc,prior);
    }
    DeleteObject(pen);
}
fn primary_label(s:&str)->bool{
    let s=s.trim().to_lowercase();
    s=="tìm kiếm"||s.starts_with("chọn agent chính")||s.starts_with("chuyển agent chính")||s.starts_with("liên hệ nhóm")
}
fn semantic_green(s:&str)->bool{
    let s=s.trim().to_lowercase();
    s.starts_with("online")||s=="sẵn sàng"||s.starts_with("đã sẵn sàng")
}
fn grid_colors(p:Palette,index:usize,selected:bool)->(u32,u32){
    (p.text,if selected{p.selection}else if index%2==0{p.row}else{p.alternate})
}
unsafe fn draw_theme_icons(item:&DrawItem)->bool{
    // v195 D173PaintThemeIcons: sun, monitor, crescent. Local GDI only.
    FillRect(item.dc,&item.rect,brush(|b|b.sidebar));
    let dpi=GetDpiForWindow(item.hwnd).max(96) as i32;
    let scale=|n:i32|n*dpi/96;
    let selected=choice().index();
    for i in 0..3{
        let cx=item.rect.left+(2*i as i32+1)*(item.rect.right-item.rect.left)/6;
        let cy=(item.rect.top+item.rect.bottom)/2;
        let color=if i==selected{rgb(48,171,245)}else{rgb(169,200,230)};
        let pen=CreatePen(0,scale(2).max(1),color);let solid=CreateSolidBrush(color);
        if pen.is_null()||solid.is_null(){if !pen.is_null(){DeleteObject(pen);}if !solid.is_null(){DeleteObject(solid);}continue;}
        let prev_pen=SelectObject(item.dc,pen);let prev_brush=SelectObject(item.dc,GetStockObject(5));
        let line=|a:i32,b:i32,c:i32,d:i32|{MoveToEx(item.dc,cx+scale(a),cy+scale(b),ptr::null_mut());LineTo(item.dc,cx+scale(c),cy+scale(d));};
        if i==0{
            Ellipse(item.dc,cx-scale(4),cy-scale(4),cx+scale(4),cy+scale(4));
            for (a,b,c,d) in [(6,0,8,0),(-6,0,-8,0),(0,6,0,8),(0,-6,0,-8),(4,4,6,6),(-4,4,-6,6),(4,-4,6,-6),(-4,-4,-6,-6)]{line(a,b,c,d);}
        }else if i==1{
            Rectangle(item.dc,cx-scale(7),cy-scale(6),cx+scale(7),cy+scale(4));line(0,4,0,7);line(-4,7,4,7);
        }else{
            SelectObject(item.dc,solid);
            let points=[(-2,-8),(5,1),(1,7),(-6,5),(-7,-3)].map(|(a,b)|super::Point{x:cx+scale(a),y:cy+scale(b)});
            Polygon(item.dc,points.as_ptr(),points.len() as i32);
            SelectObject(item.dc,brush(|b|b.sidebar));SelectObject(item.dc,GetStockObject(8));
            Ellipse(item.dc,cx-scale(2),cy-scale(8),cx+scale(9),cy+scale(3));
        }
        if !prev_pen.is_null()&&prev_pen as isize!=-1{SelectObject(item.dc,prev_pen);}
        if !prev_brush.is_null()&&prev_brush as isize!=-1{SelectObject(item.dc,prev_brush);}
        DeleteObject(pen);DeleteObject(solid);
    }
    true
}
unsafe fn draw_item(item:&DrawItem)->bool{
    if item.kind==5&&item.id==super::ID_THEME_ICONS as u32{return draw_theme_icons(item);}
    if !matches!(item.kind,3|4){return false;} // combo or button
    let p=palette();
    let disabled=item.state&4!=0;let selected=SELECTED.with(|s|s.get().contains(&(item.hwnd as usize)));
    let pressed=item.state&1!=0;
    let nav=is_nav(item.id);
    let label=if item.kind==4{read_text(item.hwnd,2048)}else if item.item==u32::MAX{String::new()}else{
        let n=SendMessageW(item.hwnd,0x0149,item.item as usize,0);
        if !(0..=2048).contains(&n){String::new()}else{
            let mut s=vec![0u16;n as usize+1];let count=SendMessageW(item.hwnd,0x0148,item.item as usize,s.as_mut_ptr()as isize);
            if count<0{String::new()}else{String::from_utf16_lossy(&s[..(count as usize).min(n as usize)])}
        }
    };
    let primary=item.kind==4&&primary_label(&label);
    let (bg,fg)=if disabled{(brush(|b|b.disabled),p.disabled_text)}
        else if selected||primary{(brush(|b|b.accent),0xffffff)}
        else if pressed{(brush(|b|b.selection),p.text)}
        else if nav{(brush(|b|b.sidebar),p.text)}
        else if item.kind==3{(brush(|b|b.input),p.text)}
        else{(brush(|b|b.surface),p.text)};
    FillRect(item.dc,&item.rect,bg);
    if !nav&&!selected{FrameRect(item.dc,&item.rect,brush(|b|b.border));}
    let nav_inset=if nav{draw_nav_glyph(item,fg);34*GetDpiForWindow(item.hwnd).max(96)as i32/96}else{6};
    let mut r=Rect{left:item.rect.left+nav_inset,top:item.rect.top,right:item.rect.right-6,bottom:item.rect.bottom};
    let font=font(item.hwnd);let old=SelectObject(item.dc,font);SetBkMode(item.dc,1);SetTextColor(item.dc,fg);
    let label=wide(&label);let flags=if item.kind==3||nav{0x20|0x4|0x8000}else{0x1|0x4|0x20|0x8000};
    DrawTextW(item.dc,label.as_ptr(),(label.len()-1)as i32,&mut r,flags);
    if !old.is_null()&&old as isize!=-1{SelectObject(item.dc,old);}
    if item.state&0x10!=0&&!disabled{let r=Rect{left:item.rect.left+3,top:item.rect.top+3,right:item.rect.right-3,bottom:item.rect.bottom-3};DrawFocusRect(item.dc,&r);}
    true
}
/// Called before taking main State so synchronous control painting cannot
/// borrow it recursively. Never sends application actions.
pub(super) unsafe fn message(hwnd:H,msg:u32,w:usize,l:isize,main:bool)->Option<isize>{
    match msg{
        0x14=>{
            let mut r=Rect::default();GetClientRect(hwnd,&mut r);
            FillRect(w as H,&r,brush(|b|b.window));
            if main{let dpi=GetDpiForWindow(hwnd).max(96);r.top=0;r.bottom=(r.bottom-24*dpi as i32/96).max(0);r.right=sidebar_width(r.right-r.left,dpi);FillRect(w as H,&r,brush(|b|b.sidebar));}
            Some(1)
        },
        0x133|0x134|0x135|0x138|0x136=>{
            let p=palette();let dc=w as H;
            if msg==0x138&&l!=0{
                let id=GetDlgCtrlID(l as H);
                let first=super::ROSTER_NOTICE_FIRST as i32;
                if (first..first+super::ROSTER_NOTICE_COUNT as i32).contains(&id){
                    let (bg,fg)=roster_notice_colors();SetTextColor(dc,fg);SetBkColor(dc,bg);SetBkMode(dc,2);
                    return Some(brush(|b|b.roster_notice)as isize);
                }
            }
            if l!=0&&GetDlgCtrlID(l as H)==super::ID_AUTOSTART as i32{SetTextColor(dc,p.text);SetBkColor(dc,p.sidebar);SetBkMode(dc,2);return Some(brush(|b|b.sidebar) as isize);}
            let input=matches!(msg,0x133|0x134);
            let fg=if msg==0x138&&l!=0&&semantic_green(&read_text(l as H,256)){p.success}else{p.text};
            SetTextColor(dc,fg);SetBkColor(dc,if input{p.input}else{p.window});SetBkMode(dc,2);
            Some(brush(|b|if input{b.input}else{b.window})as isize)
        },
        0x2b if l!=0=>draw_item(&*(l as *const DrawItem)).then_some(1),
        0x2c if l!=0=>{
            let m=&mut *(l as *mut MeasureItem);
            if m.kind==3{m.height=(22*GetDpiForWindow(hwnd).max(96)/96).max(18);Some(1)}else{None}
        },
        0x4e if l!=0=>{
            let header=&*(l as *const NotifyHeader);
            if header.code!=-12||class(header.hwnd)!="SysListView32"{return None;}
            let draw=&mut *(l as *mut ListDraw);
            if draw.base.stage==1{Some(0x20)}
            else if draw.base.stage==0x10001{
                let p=palette();
                let (fg,bg)=grid_colors(p,draw.base.item,draw.base.state&1!=0);draw.text=fg;draw.bk=bg;
                let id=GetDlgCtrlID(header.hwnd);
                Some(if id==super::ID_MANUAL_ROWS as i32||id==super::ID_ROSTER_GRID as i32{0x20|2}else{2})
            }else if draw.base.stage==0x30001{
                let id=GetDlgCtrlID(header.hwnd);
                if (id==super::ID_MANUAL_ROWS as i32&&draw.subitem==1)||(id==super::ID_ROSTER_GRID as i32&&(8..=10).contains(&draw.subitem)){
                    let mut buffer=[0u16;128];let mut cell:super::ListItem=std::mem::zeroed();
                    cell.subitem=draw.subitem;cell.text=buffer.as_mut_ptr();cell.max=buffer.len() as i32;
                    let len=SendMessageW(header.hwnd,0x1073,draw.base.item,&mut cell as *mut _ as isize);
                    let mut rect=Rect{left:0,top:draw.subitem,right:0,bottom:0};
                    if len>0&&(len as usize)<buffer.len()&&SendMessageW(header.hwnd,0x1038,draw.base.item,&mut rect as *mut _ as isize)!=0{
                        let p=palette();let dpi=GetDpiForWindow(header.hwnd).max(96) as i32;let gap=(3*dpi/96).max(1);
                        FillRect(draw.base.dc,&rect,brush(|b|if draw.base.state&1!=0{b.selection}else if draw.base.item%2==0{b.card}else{b.surface}));
                        rect.left+=gap;rect.right-=gap;rect.top+=gap;rect.bottom-=gap;
                        if rect.right>rect.left&&rect.bottom>rect.top{
                            FillRect(draw.base.dc,&rect,brush(|b|b.surface));FrameRect(draw.base.dc,&rect,brush(|b|b.border));
                            SetTextColor(draw.base.dc,p.text);SetBkMode(draw.base.dc,1);
                            DrawTextW(draw.base.dc,buffer.as_ptr(),len as i32,&mut rect,0x1|0x4|0x20|0x8000|0x800);
                        }
                        return Some(4);
                    }
                }
                Some(0)
            }else{Some(0)}
        },
        _=>None
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn vector_nav_glyphs_are_bounded_to_twenty_pixels(){
        for id in [super::super::ID_OVERVIEW,super::super::ID_SKU_TAB,super::super::ID_WEB_TAB,super::super::ID_PERFORMANCE_TAB,super::super::ID_USAGE_TAB,super::super::ID_HISTORY_TAB]{
            let segments=nav_segments(id as u32);assert!(!segments.is_empty());
            assert!(segments.iter().all(|&(a,b,c,d)|[a,b,c,d].iter().all(|v|(0..=20).contains(v))));
        }
    }
    #[test]fn sample2_roles_and_grid_colors(){
        assert_eq!(Choice::parse(" light "),Choice::Light);
        assert_eq!(Choice::parse("dark"),Choice::Dark);
        for s in ["Tìm kiếm","Chọn Agent chính","Chuyển Agent chính","Liên hệ nhóm PDA"]{assert!(primary_label(s));}
        assert!(!primary_label("Không tăng ca"));
        for s in ["ONLINE 1","Sẵn sàng","Đã sẵn sàng WMS"]{assert!(semantic_green(s));}
        assert!(!semantic_green("Chưa sẵn sàng"));
        for dark in [false,true]{let p=colors(dark);assert_eq!(grid_colors(p,0,false),(p.text,p.row));assert_eq!(grid_colors(p,1,false),(p.text,p.alternate));assert_eq!(grid_colors(p,1,true),(p.text,p.selection));}
        assert_eq!(colors(true).surface,rgb(20,34,54));assert_eq!(colors(false).success,rgb(18,130,103));
    }
    #[test]fn vn_auto_boundaries_and_palette(){
        assert!(!Choice::Auto.dark_at(-3_600_000)); // UTC 23:00 = VN 06:00
        assert!(!Choice::Auto.dark_at(10*3_600_000));
        assert!(Choice::Auto.dark_at(11*3_600_000));
        assert!(Choice::Auto.dark_at(-2*3_600_000));
        assert_eq!(Choice::parse("unknown"),Choice::Auto);
        assert_eq!(colors(true).window,rgb(14,23,38));
        assert_eq!(colors(false).row,0xffffff);
    }
}
