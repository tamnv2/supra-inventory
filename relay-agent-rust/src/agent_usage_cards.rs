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
    fn Polyline(dc:H,points:*const Point,count:i32)->i32;
    fn Polygon(dc:H,points:*const Point,count:i32)->i32;
    fn CreateFontW(height:i32,width:i32,escapement:i32,orientation:i32,weight:i32,italic:u32,underline:u32,strike:u32,charset:u32,out_precision:u32,clip_precision:u32,quality:u32,pitch:u32,face:*const u16)->H;
    fn GetTextExtentPoint32W(dc:H,text:*const u16,count:i32,size:*mut Size)->i32;
    fn CreateCompatibleDC(dc:H)->H;fn CreateCompatibleBitmap(dc:H,w:i32,h:i32)->H;fn DeleteDC(dc:H)->i32;
    fn BitBlt(dst:H,x:i32,y:i32,w:i32,h:i32,src:H,sx:i32,sy:i32,rop:u32)->i32;
}
#[repr(C)]#[derive(Default)]struct Size{cx:i32,cy:i32}
#[derive(Default)]struct View{cards:Vec<Card>,offset:i32}
thread_local!{static VIEW:RefCell<View>=RefCell::new(View::default());}
fn scale(n:i32,dpi:u32)->i32{n*dpi as i32/96}
fn columns(w:i32,dpi:u32)->i32{
    // The Win32 client rect already excludes the native scroll bar. Preserve
    // E089 breakpoints after horizontal padding, and fit a single card when
    // the available physical width cannot safely hold two.
    let available=(w-scale(21,dpi)).max(0);
    if available>=scale(1060,dpi){4}else if available>=scale(800,dpi){3}
    else if available>=scale(339,dpi){2}else{1}
}
fn geometry(cards:&[Card],w:i32,dpi:u32,mut group:impl FnMut(usize,i32),mut card:impl FnMut(&Card,Rect))->i32{
    let gap=scale(10,dpi).min((w-1).max(0)/2);let cols=columns(w,dpi) as usize;let cw=((w-gap*(cols as i32+1))/cols as i32).max(1);let mut y=gap;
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
const fn rgb(r:u32,g:u32,b:u32)->u32{r|(g<<8)|(b<<16)}
fn metric_accent(id:&str,dark:bool)->u32{
    let pair=if id.contains("rows_read"){((92,208,181),(0,153,126))}
    else if id.contains("rows_written")||id.contains("deletes"){((255,181,95),(219,127,31))}
    else if id.starts_with("cf_")||id=="cloudflare"{((101,168,255),(38,112,210))}
    else if id.starts_with("firestore_")||id=="firebase"{((255,185,86),(221,133,24))}
    else if id.starts_with("rtdb_"){((174,150,255),(118,85,203))}
    else if id.contains("drive"){((108,196,122),(52,148,76))}
    else if id.contains("sheets"){((107,215,169),(35,145,100))}
    else if id.contains("auth"){((158,173,249),(82,105,201))}
    else{((96,190,226),(36,133,182))};
    let (r,g,b)=if dark{pair.0}else{pair.1};rgb(r,g,b)
}
#[derive(Clone,Copy,Debug,PartialEq,Eq)]enum Glyph{Cloud,CloudRows,Flame,Grid}
fn glyph_kind(id:&str)->Glyph{
    if id.starts_with("cf_")||id=="cloudflare"{
        if id.contains("rows")||id.contains("storage"){Glyph::CloudRows}else{Glyph::Cloud}
    }else if id.starts_with("firestore_")||id.starts_with("rtdb_")||id=="firebase"{Glyph::Flame}
    else{Glyph::Grid}
}
#[derive(Clone,Copy)]struct CardColors{background:u32,fg:u32,muted:u32,number:u32,accent:u32,dim:bool}
fn card_colors(c:&Card,dark:bool)->CardColors{
    let dim=!matches!(c.status.as_str(),"OK"|"BILLING_PERIOD");
    let disabled=if dark{rgb(103,121,145)}else{rgb(153,165,178)};
    let background=if dim{if dark{rgb(15,29,45)}else{rgb(241,244,247)}}
        else if c.highest_percent.is_some_and(|v|v>=100.0){if dark{rgb(83,32,43)}else{rgb(255,226,232)}}
        else if c.highest_percent.is_some_and(|v|v>=85.0){if dark{rgb(75,52,29)}else{rgb(255,239,213)}}
        else{match(c.group,dark){(0,true)=>rgb(17,39,68),(0,false)=>rgb(232,242,253),
            (1,true)=>rgb(40,37,53),(1,false)=>rgb(255,245,229),(_,true)=>rgb(20,45,48),_=>rgb(231,248,242)}};
    CardColors{background,fg:if dim{disabled}else if dark{rgb(232,241,254)}else{rgb(24,44,69)},
        muted:if dim{disabled}else if dark{rgb(162,181,201)}else{rgb(91,109,129)},
        number:if dim{disabled}else if dark{rgb(25,225,197)}else{rgb(22,98,164)},
        accent:if dim{disabled}else{metric_accent(c.id,dark)},dim}
}
unsafe fn glyph(dc:H,id:&str,x:i32,y:i32,dpi:u32,color:u32){
    let pen=CreatePen(0,scale(2,dpi).max(1),color);if pen.is_null(){return;}
    let old=SelectObject(dc,pen);
    if !selected(old){DeleteObject(pen);return;}
    let point=|a:i32,b:i32|Point{x:x+scale(a,dpi),y:y+scale(b,dpi)};
    let line=|a:&[(i32,i32)]|{let pts=a.iter().map(|&(x,y)|point(x,y)).collect::<Vec<_>>();Polyline(dc,pts.as_ptr(),pts.len()as i32);};
    match glyph_kind(id){
        Glyph::Cloud|Glyph::CloudRows=>{
            line(&[(2,15),(1,12),(2,9),(4,7),(7,7),(8,4),(11,2),(14,3),(16,6),(16,9),(18,11),(17,15),(2,15)]);
            if glyph_kind(id)==Glyph::CloudRows{line(&[(5,11),(5,16)]);line(&[(9,10),(9,16)]);}
        },
        Glyph::Flame=>{
            let points=[point(9,1),point(15,12),point(11,18),point(4,15),point(2,10),point(7,13)];
            let brush=CreateSolidBrush(color);
            if !brush.is_null(){let before=SelectObject(dc,brush);if selected(before){Polygon(dc,points.as_ptr(),6);SelectObject(dc,before);}DeleteObject(brush);}
        },
        Glyph::Grid=>for row in 0..2{for col in 0..2{let a=2+col*9;let b=2+row*9;
            line(&[(a,b),(a+6,b),(a+6,b+6),(a,b+6),(a,b)]);}},
    }
    SelectObject(dc,old);DeleteObject(pen);
}
unsafe fn bar(dc:H,r:Rect,p:Option<f64>,target_known:bool,dark:bool,accent:u32){
    let track=if dark{rgb(47,68,93)}else{rgb(218,229,238)};fill(dc,&r,track,false);
    if let Some(p)=p{let end=r.left+((r.right-r.left)as f64*(p/100.0).clamp(0.0,1.0)).round()as i32;
        if end>r.left{fill(dc,&Rect{right:end,..r},risk_color(p),false);}
    }else if hatch_missing(p,target_known){let b=CreateHatchBrush(5,accent);if !b.is_null(){FillRect(dc,&r,b);DeleteObject(b);}}
}
const AXIS_HOURS:[i64;5]=[0,6,14,22,24];
fn axis_x(left:i32,right:i32,ms:i64)->i32{
    left+((right-left)as f64*ms.clamp(0,86_400_000)as f64/86_400_000.0).round()as i32
}
fn axis_spans(left:i32,right:i32,width:i32)->Option<[(i32,i32);5]>{
    if width<=0||right-left<width{return None;}
    let spans=std::array::from_fn(|i|{let x=axis_x(left,right,AXIS_HOURS[i]*3_600_000);
        let start=if i==0{left}else if i==4{right-width}else{(x-width/2).clamp(left,right-width)};
        (start,start+width)});
    spans.windows(2).all(|w|w[0].1<=w[1].0).then_some(spans)
}
fn valid_sample(t:i64,v:f64)->bool{(0..=86_400_000).contains(&t)&&v.is_finite()&&v>=0.0}
fn connect_sample(previous:Option<i64>,at:i64,gap:i64)->bool{previous.is_some_and(|p|at>p&&at-p<=gap)}
unsafe fn text_width(dc:H,s:&str)->i32{
    let t=wide(s);let mut z=Size::default();
    if GetTextExtentPoint32W(dc,t.as_ptr(),(t.len()-1)as i32,&mut z)==0{0}else{z.cx}
}
unsafe fn trend(dc:H,c:&Card,r:Rect,dpi:u32,style:CardColors,dark:bool,axis_font:H){
    let left=r.left+scale(5,dpi);let right=r.right-scale(5,dpi);
    let top=r.top+scale(3,dpi);let bottom=r.bottom-scale(18,dpi);
    if right-left<scale(32,dpi)||bottom-top<4{return;}
    let grid=if dark{rgb(61,82,110)}else{rgb(212,225,236)};
    // Blend the source overnight shading with the actual card background.
    let alpha=if dark{20}else{23};let shade=if dark{[165,180,198]}else{[120,140,164]};
    let blend=|i:usize|(((style.background>>(i*8))&255)*(255-alpha)+shade[i]*alpha)/255;
    fill(dc,&Rect{left,right:axis_x(left,right,6*3_600_000),top,bottom},rgb(blend(0),blend(1),blend(2)),false);
    for hour in AXIS_HOURS{let x=axis_x(left,right,hour*3_600_000);
        fill(dc,&Rect{left:x,right:x+1,top,bottom},grid,false);}
    let max=c.points.iter().filter(|&&(t,v)|valid_sample(t,v)).map(|(_,v)|*v).fold(0.0f64,f64::max);
    // Normalizing before the 1.08 headroom avoids overflow on extreme finite samples.
    let divisor=max.max(1.0);let headroom=if max>1.0/1.08{1.08}else{1.0};
    let pen=CreatePen(0,scale(2,dpi).max(1),style.accent);
    if !pen.is_null(){let old=SelectObject(dc,pen);if selected(old){
        let mut previous=None;for &(t,v) in &c.points{
            if !valid_sample(t,v){previous=None;continue;}
            let x=axis_x(left,right,t);
            let y=bottom-2-((bottom-top-4)as f64*(v/divisor)/headroom).round()as i32;
            if connect_sample(previous,t,c.gap_ms){LineTo(dc,x,y);}
            else{let dot=scale(1,dpi).max(1);fill(dc,&Rect{left:(x-dot).max(left),right:(x+dot+1).min(right+1),top:(y-dot).max(top),bottom:(y+dot+1).min(bottom)},style.accent,false);MoveToEx(dc,x,y,ptr::null_mut());}
            previous=Some(t);
        }SelectObject(dc,old);}DeleteObject(pen);}
    let font=if axis_font.is_null(){ptr::null_mut()}else{SelectObject(dc,axis_font)};
    // Full HH:00 labels at source positions; fall back to hour-only labels
    // on narrow native windows instead of painting overlapping text.
    let full=["00:00","06:00","14:00","22:00","24:00"];
    let compact=["00","06","14","22","24"];
    let width=full.iter().map(|s|text_width(dc,s)).max().unwrap_or(0)+2;
    let labels=axis_spans(left,right,width).map(|v|(full,v)).or_else(||{
        let width=compact.iter().map(|s|text_width(dc,s)).max().unwrap_or(0)+2;
        axis_spans(left,right,width).map(|v|(compact,v))
    });
    if let Some((labels,spans))=labels{for (s,(a,b)) in labels.into_iter().zip(spans){
        label(dc,s,Rect{left:a,right:b,top:bottom,bottom:r.bottom},style.muted);
    }}
    if selected(font){SelectObject(dc,font);}
}
unsafe fn paint_card(dc:H,c:&Card,r:Rect,dpi:u32,dark:bool,axis_font:H,number_font:H){
    let p=agent_theme::palette();let style=card_colors(c,dark);fill(dc,&r,style.background,false);fill(dc,&r,p.border,true);
    let left=r.left+scale(10,dpi);let right=r.right-scale(10,dpi);if right-left<scale(80,dpi){return;}
    let line=|y,h|Rect{left,right,top:r.top+scale(y,dpi),bottom:r.top+scale(y+h,dpi)};
    glyph(dc,c.id,left,r.top+scale(10,dpi),dpi,style.accent);
    label(dc,&c.title,Rect{left:left+scale(24,dpi),..line(8,24)},style.fg);
    let old=if number_font.is_null(){ptr::null_mut()}else{SelectObject(dc,number_font)};
    label(dc,&c.amount,line(35,30),style.number);if selected(old){SelectObject(dc,old);}
    label(dc,&c.scope,line(66,18),style.muted);trend(dc,c,line(88,72),dpi,style,dark,axis_font);
    let prefix=if matches!(c.id,"firestore_reads"|"firestore_writes"|"firestore_deletes"){"KH ca 06:00: "}
        else if c.id=="rtdb_monthly_sent"{"KH ngày: "}else{"Ngày: "};
    let target=if c.id=="cf_emails_sent"{format!("Mục tiêu 100/24h · {}",c.percent.map(|p|supra_agent_core::usage_view::percent_vn(p)).unwrap_or_else(||"thiếu dữ liệu nguồn".into()))}
        else{format!("{prefix}{}{}",c.target,if c.id=="rtdb_monthly_sent"{String::new()}else{c.percent.map(|p|format!(" · {}",supra_agent_core::usage_view::percent_vn(p))).unwrap_or_default()})};
    label(dc,&target,line(166,20),style.fg);
    bar(dc,line(188,7),c.percent,c.target!="N/A",dark,style.accent);
    label(dc,&c.alert,line(197,19),if style.dim{style.muted}else{c.highest_percent.map(risk_color).unwrap_or(style.muted)});
    let shift=if let Some((target,ratio))=&c.cycle{
        label(dc,&format!("Kỳ: {target}"),line(218,18),style.fg);bar(dc,line(238,7),*ratio,true,dark,style.accent);37
    }else{0};
    if c.id!="cf_emails_sent"{label(dc,&format!("Dự kiến 24:00: {}",c.forecast),line(218+shift,18),style.fg);}
    label(dc,&c.source,line(237+shift,17),style.muted);
}
unsafe fn draw(w:H,dc:H,width:i32,height:i32,dpi:u32){
    let p=agent_theme::palette();let dark=agent_theme::is_dark();fill(dc,&Rect{left:0,top:0,right:width,bottom:height},if dark{rgb(10,20,36)}else{rgb(242,247,252)},false);
    let font=SelectObject(dc,agent_theme::font(w));SetBkMode(dc,1);
    // One font pair per actual paint, not one GDI font per card.
    let face=wide("Segoe UI");
    let axis_font=CreateFontW(-scale(9,dpi).max(1),0,0,0,400,0,0,0,1,0,0,5,0,face.as_ptr());
    let number_font=CreateFontW(-scale(21,dpi).max(1),0,0,0,700,0,0,0,1,0,0,5,0,face.as_ptr());
    VIEW.with(|v|{let v=v.borrow();let offset=v.offset;
        geometry(&v.cards,width,dpi,|g,y|{let y=y-offset;if y+scale(30,dpi)>0&&y<height{
            let id=["cloudflare","firebase","google"][g];glyph(dc,id,scale(10,dpi),y+scale(5,dpi),dpi,metric_accent(id,dark));
            label(dc,CARD_GROUPS[g].0,Rect{left:scale(36,dpi),right:width,top:y,bottom:y+scale(26,dpi)},p.text);}},
        |c,r|{if r.bottom>offset&&r.top<offset+height{paint_card(dc,c,Rect{top:r.top-offset,bottom:r.bottom-offset,..r},dpi,dark,axis_font,number_font);}});
    });
    if selected(font){SelectObject(dc,font);}
    if !axis_font.is_null(){DeleteObject(axis_font);}if !number_font.is_null(){DeleteObject(number_font);}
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
    #[test]fn provider_palette_and_glyph_are_keyed_to_source_id(){
        assert_eq!(metric_accent("cf_do_rows_read",true),rgb(92,208,181));
        assert_eq!(metric_accent("firestore_deletes",false),rgb(219,127,31));
        assert_eq!(metric_accent("rtdb_api_hits",true),rgb(174,150,255));
        assert_eq!(metric_accent("sheets_requests",false),rgb(35,145,100));
        assert_eq!(glyph_kind("cf_do_sql_storage"),Glyph::CloudRows);
        assert_eq!(glyph_kind("firebase"),Glyph::Flame);assert_eq!(glyph_kind("drive_requests"),Glyph::Grid);
        let mut c=supra_agent_core::usage_view::cards(None,None,1_796_625_600_000).remove(0);
        c.highest_percent=Some(100.0);assert!(card_colors(&c,true).dim);
        assert_eq!(card_colors(&c,true).background,rgb(15,29,45));
        c.status="OK".into();assert_eq!(card_colors(&c,true).background,rgb(83,32,43));
        c.highest_percent=Some(85.0);assert_eq!(card_colors(&c,false).background,rgb(255,239,213));
        c.highest_percent=Some(0.0);assert_eq!(card_colors(&c,false).background,rgb(232,242,253));
    }
    #[test]fn full_day_axis_preserves_time_and_does_not_bridge_missing_samples(){
        let xs=AXIS_HOURS.map(|h|axis_x(5,105,h*3_600_000));
        assert_eq!(xs,[5,30,63,97,105]);
        assert_eq!(axis_x(0,240,6*3_600_000),60);
        assert!(axis_spans(0,240,10).is_some());assert!(axis_spans(0,240,36).is_none());
        assert!(axis_spans(0,100,25).is_none());
        assert!(valid_sample(0,0.0));assert!(!valid_sample(-1,1.0));assert!(!valid_sample(1,f64::NAN));
        assert!(connect_sample(Some(0),20*60_000,20*60_000));
        assert!(!connect_sample(Some(0),20*60_000+1,20*60_000));
        assert!(!connect_sample(Some(10),5,20*60_000));
    }
    #[test]fn source_card_geometry_is_ordered_and_bounded(){
        let cards=supra_agent_core::usage_view::cards(None,None,1_796_625_600_000);
        for (w,dpi) in [(260,96),(660,96),(860,96),(1200,96),(825,120),(1400,144)]{let mut count=0;
            let h=geometry(&cards,w,dpi,|_,_|{},|_,r|{assert!(r.left>=0&&r.right<=w&&r.bottom>r.top);count+=1;});
            assert_eq!(count,33);assert!(h>900);
        }
    }
}
