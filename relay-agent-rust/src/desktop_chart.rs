//! v195 D173ResourceSparkline: fixed 60-sample local history, no additional
//! native counter reads or timers. Unknown samples leave gaps. A double-buffered
//! Win32 child paints independently of the application State borrow.
use super::{H,Rect,Point,WndClass,wide,child,RegisterClassW,DefWindowProcW,GetClientRect,GetDpiForWindow};
use std::{cell::{Cell,RefCell},collections::VecDeque,io,ptr};
const CLASS:&str="SupraInventoryRustV2DesktopChart";
#[repr(C)]
struct Paint{dc:H,erase:i32,rect:Rect,restore:i32,update:i32,reserved:[u8;32]}
#[link(name="user32")]
extern "system"{
    fn BeginPaint(window:H,paint:*mut Paint)->H;
    fn EndPaint(window:H,paint:*const Paint)->i32;
    fn FillRect(dc:H,rect:*const Rect,brush:H)->i32;
    fn GetSysColorBrush(index:i32)->H;
    fn GetSysColor(index:i32)->u32;
    fn InvalidateRect(window:H,rect:*const Rect,erase:i32)->i32;
    fn DrawTextW(dc:H,text:*const u16,count:i32,rect:*mut Rect,flags:u32)->i32;
}
#[link(name="gdi32")]
extern "system"{
    fn CreateCompatibleDC(dc:H)->H;
    fn CreateCompatibleBitmap(dc:H,width:i32,height:i32)->H;
    fn DeleteDC(dc:H)->i32;
    fn SelectObject(dc:H,object:H)->H;
    fn DeleteObject(object:H)->i32;
    fn BitBlt(dst:H,x:i32,y:i32,w:i32,h:i32,src:H,sx:i32,sy:i32,op:u32)->i32;
    fn SetBkMode(dc:H,mode:i32)->i32;
    fn SetTextColor(dc:H,color:u32)->u32;
    fn CreatePen(style:i32,width:i32,color:u32)->H;
    fn CreateSolidBrush(color:u32)->H;
    fn MoveToEx(dc:H,x:i32,y:i32,old:*mut Point)->i32;
    fn LineTo(dc:H,x:i32,y:i32)->i32;
    fn Polygon(dc:H,points:*const Point,count:i32)->i32;
    fn Ellipse(dc:H,left:i32,top:i32,right:i32,bottom:i32)->i32;
    fn Rectangle(dc:H,left:i32,top:i32,right:i32,bottom:i32)->i32;
    fn GetStockObject(index:i32)->H;
}
const LIMIT:usize=60;
const OVERVIEW_ROWS:[(usize,usize);5]=[(0,0),(2,1),(3,3),(4,4),(1,2)];
const DETAIL_ROWS:[(usize,usize);5]=[(0,0),(2,1),(1,2),(3,3),(6,4)];
fn label_split(w:i32,detail:bool)->i32{w*(if detail{24}else{58})/100}
struct History{points:VecDeque<[Option<f64>;6]>,network_scale:f64,detail_network_scale:f64,details:[String;5],overview:[String;5]}
impl Default for History{
    fn default()->Self{Self{points:VecDeque::with_capacity(LIMIT),network_scale:1.0,detail_network_scale:1.0,details:["CPU","RAM","GPU","Ổ đĩa","Mạng"].map(|s|format!("{s} · Đang thu thập")),overview:["CPU","RAM","GPU","Ổ đĩa","Mạng"].map(|s|format!("{s} · Đang đọc tài nguyên"))}}
}
impl History{
    fn push(&mut self,mut row:[Option<f64>;6]){
        for (i,value) in row.iter_mut().enumerate(){
            *value=value.filter(|n|n.is_finite()&&*n>=0.0).map(|n|if i<4{n.min(100.0)}else{n});
        }
        if self.points.len()==LIMIT{self.points.pop_front();}
        self.points.push_back(row);
        let max=self.points.iter().flat_map(|p|[p[4],p[5]]).flatten().fold(0.0f64,f64::max);
        self.network_scale=(max*1.10).max(self.network_scale*0.98).max(1.0);
        let total=self.points.iter().filter_map(|p|series_value(p,6)).fold(0.0f64,f64::max);
        self.detail_network_scale=(total*1.10).max(self.detail_network_scale*0.98).max(1.0);
    }
}
thread_local!{
    static HISTORY:RefCell<History>=RefCell::new(History::default());
    static DETAIL:Cell<bool>=const{Cell::new(false)};
}
pub(super) fn detail_active()->bool{DETAIL.with(Cell::get)}
pub(super) fn set_detail(window:H,enabled:bool){
    if DETAIL.with(|d|d.replace(enabled))!=enabled{unsafe{InvalidateRect(window,ptr::null(),0);}}
}
pub(super) fn push(window:H,row:[Option<f64>;6],details:[String;5],overview:[String;5]){
    HISTORY.with(|h|{let mut h=h.borrow_mut();h.push(row);h.details=details;h.overview=overview;});
    unsafe{InvalidateRect(window,ptr::null(),0);}
}
fn series_value(row:&[Option<f64>;6],idx:usize)->Option<f64>{
    if idx==6{if row[4].is_none()&&row[5].is_none(){return None;}let total=row[4].unwrap_or(0.0)+row[5].unwrap_or(0.0);total.is_finite().then_some(total)}
    else{row.get(idx).copied().flatten()}
}
pub(super) fn register(instance:H)->io::Result<()>{
    let name=wide(CLASS);
    let class=WndClass{style:3,proc:Some(proc),cls_extra:0,wnd_extra:0,instance,icon:ptr::null_mut(),
        cursor:ptr::null_mut(),background:ptr::null_mut(),menu:ptr::null(),class:name.as_ptr()};
    if unsafe{RegisterClassW(&class)}==0{return Err(io::Error::last_os_error());}
    Ok(())
}
pub(super) fn create(parent:H,instance:H)->io::Result<H>{child(parent,instance,CLASS,"",0,0,0)}
fn rgb(r:u32,g:u32,b:u32)->u32{r|(g<<8)|(b<<16)}
fn selected(o:H)->bool{!o.is_null()&&o as isize != -1}
unsafe fn lines(dc:H,style:i32,width:i32,color:u32,draw:impl FnOnce()){
    let pen=CreatePen(style,width,color);
    if pen.is_null(){return;}
    let old=SelectObject(dc,pen);
    if selected(old){draw();SelectObject(dc,old);}
    DeleteObject(pen);
}
fn blend(fg:u32,bg:u32,alpha:u32)->u32{
    let channel=|shift:u32|(((fg>>shift)&255)*alpha+((bg>>shift)&255)*(255-alpha)+127)/255;
    rgb(channel(0),channel(8),channel(16))
}
fn trace_points(h:&History,idx:usize,rect:&Rect,scale:f64)->Vec<Option<(i32,i32)>>{
    h.points.iter().enumerate().map(|(i,p)|series_value(p,idx).map(|n|{
        let x=rect.left+(rect.right-rect.left)*i as i32/(LIMIT as i32-1);
        let y=rect.bottom-((n/scale).clamp(0.0,1.0)*(rect.bottom-rect.top)as f64).round()as i32;
        (x,y)
    })).collect()
}
unsafe fn filled(dc:H,points:&[(i32,i32)],bottom:i32,color:u32){
    if points.len()<2{return;}
    let mut poly=Vec::with_capacity(points.len()+2);
    poly.push(Point{x:points[0].0,y:bottom});
    poly.extend(points.iter().map(|&(x,y)|Point{x,y}));
    poly.push(Point{x:points[points.len()-1].0,y:bottom});
    let brush=CreateSolidBrush(color);if brush.is_null(){return;}
    let old_brush=SelectObject(dc,brush);let old_pen=SelectObject(dc,GetStockObject(8));
    if selected(old_brush)&&selected(old_pen){Polygon(dc,poly.as_ptr(),poly.len()as i32);}
    if selected(old_pen){SelectObject(dc,old_pen);}
    if selected(old_brush){SelectObject(dc,old_brush);}
    DeleteObject(brush);
}
unsafe fn dot(dc:H,x:i32,y:i32,r:i32,color:u32){
    let brush=CreateSolidBrush(color);if brush.is_null(){return;}
    let old_brush=SelectObject(dc,brush);let old_pen=SelectObject(dc,GetStockObject(8));
    if selected(old_brush)&&selected(old_pen){Ellipse(dc,x-r,y-r,x+r+1,y+r+1);}
    if selected(old_pen){SelectObject(dc,old_pen);}
    if selected(old_brush){SelectObject(dc,old_brush);}
    DeleteObject(brush);
}
unsafe fn series(dc:H,h:&History,idx:usize,rect:&Rect,scale:f64,color:u32,background:u32,radius:i32,fill:bool){
    let points=trace_points(h,idx,rect,scale);
    if points.iter().flatten().count()<2{return;}
    let dark=((background&255)+((background>>8)&255)+((background>>16)&255))<291;
    let shade=blend(color,background,if dark{42}else{26});
    let mut run=Vec::with_capacity(LIMIT);
    for p in points.iter().copied().chain(std::iter::once(None)){
        if let Some(p)=p{run.push(p);continue;}
        if run.len()>=2{
            if fill{filled(dc,&run,rect.bottom,shade);}
            lines(dc,0,2,color,||{
                MoveToEx(dc,run[0].0,run[0].1,ptr::null_mut());
                for &(x,y) in &run[1..]{LineTo(dc,x,y);}
            });
        }
        run.clear();
    }
    // Do not present a stale last valid point as the current value.
    if let Some(Some((x,y)))=points.last(){dot(dc,*x,*y,radius,color);}
}
unsafe fn glyph(dc:H,kind:usize,x:i32,y:i32,sz:i32,color:u32){
    let p=|n:i32|n*sz/22;
    let line=|a:i32,b:i32,c:i32,d:i32|{MoveToEx(dc,x+p(a),y+p(b),ptr::null_mut());LineTo(dc,x+p(c),y+p(d));};
    lines(dc,0,2,color,||{
        let old=SelectObject(dc,GetStockObject(5)); // NULL_BRUSH
        match kind{
            0=>{Rectangle(dc,x+p(4),y+p(4),x+p(18),y+p(18));for i in [5,9,13,17]{line(0,i,4,i);line(18,i,22,i);}},
            1=>{Rectangle(dc,x+p(2),y+p(6),x+p(20),y+p(18));for i in [6,11,16]{line(i,8,i,16);}},
            2=>{Rectangle(dc,x+p(2),y+p(5),x+p(20),y+p(19));Ellipse(dc,x+p(7),y+p(9),x+p(15),y+p(16));},
            3=>{for (a,b,c,d) in [(2,11,6,7),(6,7,11,6),(11,6,16,7),(16,7,20,11),(6,14,11,10),(11,10,16,14)]{line(a,b,c,d);}},
            _=>{Rectangle(dc,x+p(2),y+p(5),x+p(20),y+p(19));line(6,10,16,10);line(6,14,13,14);}
        }
        if selected(old){SelectObject(dc,old);}
    });
    if kind==3{dot(dc,x+p(11),y+p(18),1,color);}
}
unsafe fn draw(dc:H,w:i32,h:i32,dpi:u32){
    let area=Rect{left:0,top:0,right:w,bottom:h};
    let palette=super::agent_theme::palette();
    let brush=CreateSolidBrush(palette.card);if brush.is_null(){FillRect(dc,&area,GetSysColorBrush(5));}else{FillRect(dc,&area,brush);DeleteObject(brush);}
    let scale=|v:i32|(v*dpi as i32/96).max(1);
    let old_font=SelectObject(dc,GetStockObject(17));
    SetBkMode(dc,1);
    SetTextColor(dc,palette.text);
    if detail_active(){
        // v195 Performance Details: five vertical rows, labels 24%,
        // graphs 76%; 60 points, percent axes and autoscaled total Mbps.
        HISTORY.with(|history|{
            let hist=history.borrow();
            for (i,(idx,label_idx)) in DETAIL_ROWS.into_iter().enumerate(){
                let top=h*i as i32/5;let bottom=h*(i as i32+1)/5;
                let split=label_split(w,true);
                let mut title=Rect{left:scale(12),top:top+scale(4),right:(split-scale(8)).max(scale(12)),bottom:bottom-scale(4)};
                let label=wide(&hist.details[label_idx]);DrawTextW(dc,label.as_ptr(),(label.len()-1)as i32,&mut title,0x20|0x4|0x8000);
                let rect=Rect{left:split+scale(5),top:top+scale(8),right:w-scale(12),bottom:bottom-scale(8)};
                if rect.right<=rect.left||rect.bottom<=rect.top{continue;}
                lines(dc,2,1,palette.border,||{
                    for k in 1..4{let y=rect.top+(rect.bottom-rect.top)*k/4;MoveToEx(dc,rect.left,y,ptr::null_mut());LineTo(dc,rect.right,y);}
                });
                series(dc,&hist,idx,&rect,if idx==6{hist.detail_network_scale}else{100.0},rgb(0,142,136),palette.card,scale(2),true);
                if i<4{lines(dc,0,1,palette.border,||{MoveToEx(dc,0,bottom-1,ptr::null_mut());LineTo(dc,w,bottom-1);});}
            }
        });
        if selected(old_font){SelectObject(dc,old_font);}
        return;
    }
    // v195 overview: five stacked resource rows, label/graph 58/42.
    // Reuse the existing history and paint lane; no extra sample or timer.
    if h/5>=scale(18){
        HISTORY.with(|history|{
            let hist=history.borrow();let split=label_split(w,false);
            for (i,(idx,label_idx)) in OVERVIEW_ROWS.into_iter().enumerate(){
                let top=h*i as i32/5;let bottom=h*(i as i32+1)/5;
                let icon=scale(22).min((bottom-top-scale(4)).max(1));
                glyph(dc,i,scale(5),top+(bottom-top-icon)/2,icon,rgb(0,142,136));
                let mut title=Rect{left:scale(32),top:top+scale(2),right:split-scale(5),bottom:bottom-scale(2)};
                let label=wide(&hist.overview[label_idx]);DrawTextW(dc,label.as_ptr(),(label.len()-1)as i32,&mut title,0x20|0x4|0x8000);
                let rect=Rect{left:split+scale(3),top:top+scale(4),right:w-scale(6),bottom:bottom-scale(4)};
                if rect.right<=rect.left||rect.bottom<=rect.top{continue;}
                lines(dc,2,1,palette.border,||{
                    for k in 1..4{let y=rect.top+(rect.bottom-rect.top)*k/4;MoveToEx(dc,rect.left,y,ptr::null_mut());LineTo(dc,rect.right,y);}
                });
                series(dc,&hist,idx,&rect,if idx==4{hist.network_scale}else{100.0},rgb(0,142,136),palette.card,scale(2),true);
                if idx==4{series(dc,&hist,5,&rect,hist.network_scale,rgb(66,125,220),palette.card,scale(2),false);}
                if i<4{lines(dc,0,1,palette.border,||{MoveToEx(dc,0,bottom-1,ptr::null_mut());LineTo(dc,w,bottom-1);});}
            }
        });
    }
    if selected(old_font){SelectObject(dc,old_font);}
}
unsafe extern "system" fn proc(window:H,msg:u32,w:usize,l:isize)->isize{
    match msg{
        0x14=>1, // no second background erase
        0x0f=>{
            let mut ps:Paint=std::mem::zeroed();
            let dc=BeginPaint(window,&mut ps);
            if !dc.is_null(){
                let mut r=Rect::default();GetClientRect(window,&mut r);
                let (width,height)=(r.right-r.left,r.bottom-r.top);
                let dpi=GetDpiForWindow(window).max(96);
                if width>0&&height>0{
                    // Do not allocate an unbounded offscreen bitmap for an
                    // unusually large virtual desktop.
                    let mem=if i64::from(width)*i64::from(height)<=8_000_000{CreateCompatibleDC(dc)}else{ptr::null_mut()};
                    if mem.is_null(){draw(dc,width,height,dpi);}
                    else{
                        let bmp=CreateCompatibleBitmap(dc,width,height);
                        if bmp.is_null(){draw(dc,width,height,dpi);}
                        else{
                            let old=SelectObject(mem,bmp);
                            if selected(old){
                                draw(mem,width,height,dpi);
                                if BitBlt(dc,0,0,width,height,mem,0,0,0x00cc0020)==0{draw(dc,width,height,dpi);}
                                SelectObject(mem,old);
                            }else{draw(dc,width,height,dpi);}
                            DeleteObject(bmp);
                        }
                        DeleteDC(mem);
                    }
                }
                EndPaint(window,&ps);
            }
            0
        },
        _=>DefWindowProcW(window,msg,w,l),
    }
}
#[cfg(test)]
mod tests{
    #[test]fn trace_points_preserve_unknown_gaps_and_blend_endpoints(){
        let mut h=History::default();
        h.push([Some(0.0),None,None,None,None,None]);
        h.push([None;6]);h.push([Some(100.0),None,None,None,None,None]);
        let r=Rect{left:0,top:0,right:59,bottom:100};
        assert_eq!(trace_points(&h,0,&r,100.0),vec![Some((0,100)),None,Some((2,0))]);
        assert_eq!(blend(rgb(0,142,136),rgb(255,255,255),0),rgb(255,255,255));
        assert_eq!(blend(rgb(0,142,136),rgb(255,255,255),255),rgb(0,142,136));
    }
    #[test]fn resource_rows_match_legacy_order_and_split(){
        assert_eq!(super::OVERVIEW_ROWS,[(0,0),(2,1),(3,3),(4,4),(1,2)]);
        assert_eq!(super::DETAIL_ROWS,[(0,0),(2,1),(1,2),(3,3),(6,4)]);
        assert_eq!(super::label_split(500,false),290);assert_eq!(super::label_split(500,true),120);
    }
    use super::*;
    #[test]fn bounded_history_unknown_samples_and_network_hysteresis(){
        let mut h=History::default();
        h.push([Some(140.0),None,Some(-1.0),Some(f64::NAN),Some(200.0),Some(1.0)]);
        assert_eq!(h.points[0][0],Some(100.0));assert_eq!(h.points[0][1],None);
        assert_eq!(h.points[0][2],None);assert_eq!(h.points[0][3],None);
        assert!(h.network_scale>=220.0);
        assert_eq!(series_value(&h.points[0],6),Some(201.0));assert!(h.detail_network_scale>=221.0);
        assert_eq!(series_value(&[None,None,None,None,Some(1.0),None],6),Some(1.0));
        assert_eq!(series_value(&[None;6],6),None);
        for _ in 0..60{h.push([None,None,None,None,Some(1.0),Some(0.0)]);}
        assert_eq!(h.points.len(),60);assert!(h.network_scale>1.1);
        assert!(h.points.iter().all(|p|p[0].is_none()));
    }
}
