//! Native E089 card-only Usage view, with optional existing table in the shell.
//! Paint visible cards only, from already received aggregate snapshots.
use super::{H,Rect,Point,WndClass,wide,child,RegisterClassW,DefWindowProcW,GetClientRect,GetDpiForWindow,agent_theme};
use supra_agent_core::usage_view::{Card,CARD_GROUPS};
use std::{cell::RefCell,io,ptr};
const CLASS:&str="SupraInventoryRustV2UsageCards";
#[repr(C)]struct Paint{dc:H,erase:i32,rect:Rect,restore:i32,update:i32,reserved:[u8;32]}
#[repr(C)]struct Scroll{size:u32,mask:u32,min:i32,max:i32,page:u32,pos:i32,track:i32}
#[link(name="user32")]extern "system"{
    fn BeginPaint(w:H,p:*mut Paint)->H;fn EndPaint(w:H,p:*const Paint)->i32;
    fn FillRect(dc:H,r:*const Rect,b:H)->i32;fn FrameRect(dc:H,r:*const Rect,b:H)->i32;
    fn DrawTextW(dc:H,t:*const u16,n:i32,r:*mut Rect,f:u32)->i32;
    fn SetScrollInfo(w:H,bar:i32,s:*const Scroll,redraw:i32)->i32;
    fn GetScrollInfo(w:H,bar:i32,s:*mut Scroll)->i32;
    fn InvalidateRect(w:H,r:*const Rect,erase:i32)->i32;
    fn UpdateWindow(w:H)->i32;
}
#[link(name="gdi32")]extern "system"{
    fn CreateSolidBrush(c:u32)->H;fn CreateHatchBrush(style:i32,c:u32)->H;fn DeleteObject(h:H)->i32;
    fn SetBkMode(dc:H,m:i32)->i32;fn SetTextColor(dc:H,c:u32)->u32;fn SelectObject(dc:H,o:H)->H;
    fn CreatePen(style:i32,width:i32,color:u32)->H;fn MoveToEx(dc:H,x:i32,y:i32,old:*mut Point)->i32;fn LineTo(dc:H,x:i32,y:i32)->i32;
    fn CreateCompatibleDC(dc:H)->H;fn CreateCompatibleBitmap(dc:H,w:i32,h:i32)->H;fn DeleteDC(dc:H)->i32;
    fn BitBlt(dst:H,x:i32,y:i32,w:i32,h:i32,src:H,sx:i32,sy:i32,rop:u32)->i32;
}
#[derive(Default)]struct View{cards:Vec<Card>,offset:i32}
thread_local!{static VIEW:RefCell<View>=RefCell::new(View::default());}
fn scale(n:i32,dpi:u32)->i32{n*dpi as i32/96}
fn columns(w:i32,dpi:u32)->i32{if w>=scale(1060,dpi){4}else if w>=scale(800,dpi){3}else{2}}
fn geometry(cards:&[Card],w:i32,dpi:u32,mut group:impl FnMut(usize,i32),mut card:impl FnMut(&Card,Rect))->i32{
    let gap=scale(10,dpi);let cols=columns(w,dpi) as usize;let cw=((w-gap*(cols as i32+1))/cols as i32).max(1);let mut y=gap;
    for g in 0..CARD_GROUPS.len(){
        let items:Vec<_>=cards.iter().filter(|c|c.group==g).collect();if items.is_empty(){continue;}
        group(g,y);y+=scale(30,dpi);
        for row in items.chunks(cols){
            let height=scale(if row.iter().any(|c|c.cycle.is_some()){294}else{257},dpi);
            for (i,c) in row.iter().enumerate(){let x=gap+i as i32*(cw+gap);
                card(c,Rect{left:x,top:y,right:x+cw,bottom:y+scale(if c.cycle.is_some(){294}else{257},dpi)});}
            y+=height+gap;
        }
    }
    y
}
fn dimensions(w:H)->(i32,i32,u32){let mut r=Rect::default();unsafe{GetClientRect(w,&mut r);}(r.right.max(1),r.bottom.max(1),unsafe{GetDpiForWindow(w)}.max(96))}
fn scroll(w:H,requested:Option<i32>){
    let (width,height,dpi)=dimensions(w);
    let s=VIEW.with(|v|{let mut v=v.borrow_mut();let total=geometry(&v.cards,width,dpi,|_,_|{},|_,_|{});
        v.offset=requested.unwrap_or(v.offset).clamp(0,(total-height).max(0));
        Scroll{size:std::mem::size_of::<Scroll>()as u32,mask:7,min:0,max:(total-1).max(0),page:height as u32,pos:v.offset,track:0}});
    unsafe{SetScrollInfo(w,1,&s,1);InvalidateRect(w,ptr::null(),0);}
}
pub(super) fn set(w:H,cards:Vec<Card>){VIEW.with(|v|v.borrow_mut().cards=cards);scroll(w,None);}
pub(super) fn register(instance:H)->io::Result<()>{
    let name=wide(CLASS);let c=WndClass{style:3,proc:Some(proc),cls_extra:0,wnd_extra:0,instance,icon:ptr::null_mut(),cursor:ptr::null_mut(),background:ptr::null_mut(),menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&c)}==0{Err(io::Error::last_os_error())}else{Ok(())}
}
pub(super) fn create(parent:H,instance:H)->io::Result<H>{child(parent,instance,CLASS,"",0,0x00200000|0x00010000,0)}
fn selected(h:H)->bool{!h.is_null()&&h as isize != -1}
unsafe fn fill(dc:H,r:&Rect,color:u32,frame:bool){let b=CreateSolidBrush(color);if !b.is_null(){if frame{FrameRect(dc,r,b);}else{FillRect(dc,r,b);}DeleteObject(b);}}
unsafe fn label(dc:H,s:&str,mut r:Rect,color:u32){let t=wide(s);SetTextColor(dc,color);DrawTextW(dc,t.as_ptr(),(t.len()-1)as i32,&mut r,0x20|0x4|0x8000|0x800);}
// COLORREF values of the active E089RiskColor RGB palette.
fn risk_color(p:f64)->u32{if p>=95.0{0x5c52e4}else if p>=70.0{0x3aa0e6}else{0x9caf10}}
fn hatch_missing(p:Option<f64>,target_known:bool)->bool{target_known&&p.is_none()}
unsafe fn bar(dc:H,r:Rect,p:Option<f64>,target_known:bool){
    let palt=agent_theme::palette();fill(dc,&r,palt.disabled,false);
    if let Some(p)=p{let end=r.left+((r.right-r.left)as f64*(p/100.0).clamp(0.0,1.0)).round()as i32;
        if end>r.left{fill(dc,&Rect{right:end,..r},risk_color(p),false);}
    }else if hatch_missing(p,target_known){let b=CreateHatchBrush(5,palt.border);if !b.is_null(){FillRect(dc,&r,b);DeleteObject(b);}}
}
unsafe fn trend(dc:H,c:&Card,r:Rect,dpi:u32){
    let p=agent_theme::palette();fill(dc,&Rect{right:r.left+(r.right-r.left)/4,..r},p.disabled,false);
    fill(dc,&r,p.border,true);
    let max=c.points.iter().map(|(_,v)|*v).fold(1.0f64,f64::max);
    let pen=CreatePen(0,scale(2,dpi).max(1),p.accent);
    if !pen.is_null(){let old=SelectObject(dc,pen);if selected(old){
        let mut previous=None;for &(t,v) in &c.points{
            let x=r.left+((r.right-r.left-1)as f64*t as f64/86_400_000.0)as i32;
            let y=r.bottom-1-((r.bottom-r.top-2)as f64*v/max)as i32;
            if previous.is_some_and(|last|t-last<=c.gap_ms){LineTo(dc,x,y);}else{MoveToEx(dc,x,y,ptr::null_mut());LineTo(dc,x+1,y);MoveToEx(dc,x,y,ptr::null_mut());}
            previous=Some(t);
        }SelectObject(dc,old);}DeleteObject(pen);}
    for (hour,txt) in [(0,"00"),(6,"06"),(14,"14"),(22,"22"),(24,"24")]{let x=r.left+(r.right-r.left)*hour/24;
        label(dc,txt,Rect{left:(x-scale(9,dpi)).clamp(r.left,(r.right-scale(20,dpi)).max(r.left)),right:r.right,top:r.bottom,bottom:r.bottom+scale(16,dpi)},p.muted);}
}
unsafe fn paint_card(dc:H,c:&Card,r:Rect,dpi:u32){
    let p=agent_theme::palette();fill(dc,&r,p.card,false);fill(dc,&r,p.border,true);
    let left=r.left+scale(10,dpi);let right=r.right-scale(10,dpi);if right-left<scale(80,dpi){return;}
    let line=|y,h|Rect{left,right,top:r.top+scale(y,dpi),bottom:r.top+scale(y+h,dpi)};
    label(dc,&c.title,line(8,24),p.text);label(dc,&c.amount,line(35,30),p.accent);
    label(dc,&c.scope,line(66,18),p.muted);trend(dc,c,line(88,56),dpi);
    label(dc,&format!("Ngày: {}",c.target),line(166,20),p.text);
    bar(dc,line(188,7),c.percent,c.target!="N/A");
    label(dc,&format!("{} · {}",c.percent.map(|v|format!("{v:.1}%")).unwrap_or_else(||"N/A".into()),c.status),line(197,19),p.text);
    let shift=if let Some((target,ratio))=&c.cycle{
        label(dc,&format!("Kỳ: {target}"),line(218,18),p.text);bar(dc,line(238,7),*ratio,true);37
    }else{0};
    label(dc,&format!("Dự báo: {}",c.forecast),line(218+shift,18),p.muted);
    label(dc,&c.source,line(237+shift,17),p.muted);
}
unsafe fn draw(w:H,dc:H,width:i32,height:i32,dpi:u32){
    let p=agent_theme::palette();fill(dc,&Rect{left:0,top:0,right:width,bottom:height},p.window,false);
    let font=SelectObject(dc,agent_theme::font(w));SetBkMode(dc,1);
    VIEW.with(|v|{let v=v.borrow();let offset=v.offset;
        geometry(&v.cards,width,dpi,|g,y|{let y=y-offset;if y+scale(30,dpi)>0&&y<height{label(dc,CARD_GROUPS[g].0,Rect{left:scale(10,dpi),right:width,top:y,bottom:y+scale(26,dpi)},p.text);}},
        |c,r|{if r.bottom>offset&&r.top<offset+height{paint_card(dc,c,Rect{top:r.top-offset,bottom:r.bottom-offset,..r},dpi);}});
    });
    if selected(font){SelectObject(dc,font);}
}
unsafe extern "system" fn proc(w:H,msg:u32,wp:usize,lp:isize)->isize{
    match msg{
        0x14=>1,
        5=>{scroll(w,None);0},
        0x115|0x20a|0x100=>{
            let (_,height,dpi)=dimensions(w);let pos=VIEW.with(|v|v.borrow().offset);
            let next=if msg==0x20a{pos-((wp>>16)as i16 as i32)*scale(60,dpi)/120}
                else if msg==0x100{match wp{0x26=>pos-scale(40,dpi),0x28=>pos+scale(40,dpi),0x21=>pos-height,0x22=>pos+height,0x24=>0,0x23=>i32::MAX,_=>return DefWindowProcW(w,msg,wp,lp)}}
                else{match wp&0xffff{0=>pos-scale(40,dpi),1=>pos+scale(40,dpi),2=>pos-height,3=>pos+height,4|5=>{let mut s=Scroll{size:std::mem::size_of::<Scroll>()as u32,mask:0x10,min:0,max:0,page:0,pos:0,track:0};if GetScrollInfo(w,1,&mut s)==0{pos}else{s.track}},6=>0,7=>i32::MAX,_=>pos}};
            scroll(w,Some(next));0
        },
        0x0f=>{let mut ps:Paint=std::mem::zeroed();let dc=BeginPaint(w,&mut ps);if !dc.is_null(){
            let (width,height,dpi)=dimensions(w);
            let mem=if i64::from(width)*i64::from(height)<=8_000_000{CreateCompatibleDC(dc)}else{ptr::null_mut()};
            if mem.is_null(){draw(w,dc,width,height,dpi);}else{
                let bmp=CreateCompatibleBitmap(dc,width,height);if bmp.is_null(){draw(w,dc,width,height,dpi);}else{
                    let old=SelectObject(mem,bmp);if selected(old){draw(w,mem,width,height,dpi);if BitBlt(dc,0,0,width,height,mem,0,0,0x00cc0020)==0{draw(w,dc,width,height,dpi);}SelectObject(mem,old);}else{draw(w,dc,width,height,dpi);}DeleteObject(bmp);
                }DeleteDC(mem);
            }EndPaint(w,&ps);
        }0},
        _=>DefWindowProcW(w,msg,wp,lp)
    }
}
pub(super) fn smoke(w:H)->bool{
    set(w,supra_agent_core::usage_view::cards(None,None,1_796_625_600_000));
    unsafe{super::MoveWindow(w,0,0,850,360,1);super::ShowWindow(w,5);UpdateWindow(w);}
    scroll(w,Some(100));let ok=VIEW.with(|v|{let v=v.borrow();v.cards.len()==33&&v.offset==100});
    set(w,vec![]);unsafe{super::ShowWindow(w,0);}ok&&VIEW.with(|v|v.borrow().offset==0)
}
#[cfg(test)]mod tests{use super::*;
    #[test]fn active_risk_threshold_and_missing_target_hatch_match_v195(){
        assert_eq!(risk_color(0.0),0x9caf10);assert_eq!(risk_color(69.9),0x9caf10);
        assert_eq!(risk_color(70.0),0x3aa0e6);assert_eq!(risk_color(94.9),0x3aa0e6);
        assert_eq!(risk_color(95.0),0x5c52e4);assert_eq!(risk_color(100.0),0x5c52e4);
        assert!(hatch_missing(None,true));assert!(!hatch_missing(None,false));
        assert!(!hatch_missing(Some(0.0),true));
    }
    #[test]fn source_card_geometry_is_ordered_and_bounded(){
        let cards=supra_agent_core::usage_view::cards(None,None,1_796_625_600_000);
        for (w,dpi) in [(660,96),(860,96),(1200,96),(1400,144)]{let mut count=0;
            let h=geometry(&cards,w,dpi,|_,_|{},|_,r|{assert!(r.left>=0&&r.right<=w&&r.bottom>r.top);count+=1;});
            assert_eq!(count,33);assert!(h>900);
        }
    }
}
