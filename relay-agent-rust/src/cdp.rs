//! Serial CDP messages for the owned Agent WebView2 host. Never connect to
//! a non-loopback endpoint; only the separate SKU selector admits its marker.
use serde_json::{json,Value};
use std::time::{Duration,Instant};
pub const CONFIRM_URL:&str="https://wms-supra.winmart.vn/sft3/app/saleorder/auto-pickpack-confirm";
const WMS_ORIGIN:&str="https://wms-supra.winmart.vn";
pub const MAX_MESSAGE:usize=2*1024*1024;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Error{InvalidTarget,Transport,Timeout,Closed,Protocol,Denied,Oversize,NotReady}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Target{path:String}
impl Target{pub fn path(&self)->&str{&self.path}}
pub fn confirm_url(s:&str)->bool{
    let Some(tail)=s.strip_prefix(CONFIRM_URL)else{return false;};
    (tail.is_empty()||tail.starts_with('?')||tail.starts_with('#'))&&
        !s.ends_with("#d167-sku-readonly")
}
fn wms_url(s:&str)->bool{
    let Some(tail)=s.strip_prefix(WMS_ORIGIN)else{return false;};
    (tail.is_empty()||tail.starts_with('/'))&&!s.ends_with("#d167-sku-readonly")
}
pub fn select_target(data:&[u8],port:u16)->Result<Target,Error>{
    if port==0||data.len()>MAX_MESSAGE{return Err(Error::InvalidTarget);}
    let v:Value=serde_json::from_slice(data).map_err(|_|Error::Protocol)?;
    let items=v.as_array().ok_or(Error::Protocol)?;
    let mut exact=Vec::new();let mut fallback=Vec::new();
    for item in items{
        if item.get("type").and_then(Value::as_str)!=Some("page"){continue;}
        let Some(url)=item.get("url").and_then(Value::as_str).filter(|s|wms_url(s))else{continue;};
        let Some(ws)=item.get("webSocketDebuggerUrl").and_then(Value::as_str)else{continue;};
        let p1=format!("ws://127.0.0.1:{port}/devtools/page/");
        let p2=format!("ws://localhost:{port}/devtools/page/");
        let Some(id)=ws.strip_prefix(&p1).or_else(||ws.strip_prefix(&p2))else{continue;};
        if id.is_empty()||id.len()>200||!id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_')){continue;}
        let target=Target{path:format!("/devtools/page/{id}")};
        if confirm_url(url){exact.push(target);}else{fallback.push(target);}
    }
    if exact.len()==1{return Ok(exact.remove(0));}
    if exact.is_empty()&&fallback.len()==1{return Ok(fallback.remove(0));}
    Err(Error::InvalidTarget)
}
pub const SKU_SIDE_URL:&str="https://wms-supra.winmart.vn/sft3/app/saleorder/auto-pickpack-confirm#d167-sku-readonly";
pub(crate) fn select_sku_target(data:&[u8],port:u16)->Result<Target,Error>{
    if port==0||data.len()>MAX_MESSAGE{return Err(Error::InvalidTarget);}
    let v:Value=serde_json::from_slice(data).map_err(|_|Error::Protocol)?;
    let mut found=None;
    for item in v.as_array().ok_or(Error::Protocol)?{
        if item["type"].as_str()!=Some("page")||item["url"].as_str()!=Some(SKU_SIDE_URL){continue;}
        let ws=item["webSocketDebuggerUrl"].as_str().ok_or(Error::InvalidTarget)?;
        let a=format!("ws://127.0.0.1:{port}/devtools/page/");
        let b=format!("ws://localhost:{port}/devtools/page/");
        let id=ws.strip_prefix(&a).or_else(||ws.strip_prefix(&b)).ok_or(Error::InvalidTarget)?;
        if id.is_empty()||id.len()>200||!id.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'-'|b'_'))||found.is_some(){return Err(Error::InvalidTarget);}
        found=Some(Target{path:format!("/devtools/page/{id}")});
    }
    found.ok_or(Error::InvalidTarget)
}
/// Separate offline-smoke selector; never used by normal WMS attachment.
#[cfg(windows)]
pub(crate) fn select_smoke_target(data:&[u8],port:u16)->Result<Target,Error>{
    if port==0||data.len()>MAX_MESSAGE{return Err(Error::InvalidTarget);}
    let v:Value=serde_json::from_slice(data).map_err(|_|Error::Protocol)?;
    let mut found=None;
    for item in v.as_array().ok_or(Error::Protocol)?{
        if item["type"].as_str()!=Some("page"){continue;}
        if item["url"].as_str()!=Some("about:blank")||found.is_some(){return Err(Error::InvalidTarget);}
        let ws=item["webSocketDebuggerUrl"].as_str().ok_or(Error::InvalidTarget)?;
        let a=format!("ws://127.0.0.1:{port}/devtools/page/");
        let b=format!("ws://localhost:{port}/devtools/page/");
        let id=ws.strip_prefix(&a).or_else(||ws.strip_prefix(&b)).ok_or(Error::InvalidTarget)?;
        if id.is_empty()||id.len()>200||!id.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'-'|b'_')){return Err(Error::InvalidTarget);}
        found=Some(Target{path:format!("/devtools/page/{id}")});
    }
    found.ok_or(Error::InvalidTarget)
}
pub trait Wire{
    fn send(&mut self,message:&str)->Result<(),Error>;
    /// Return a complete UTF-8 message, not an arbitrary WebSocket fragment.
    /// Must honor the supplied finite deadline, fail closed on disconnect.
    fn receive(&mut self,timeout:Duration)->Result<Option<String>,Error>;
}
pub struct Client<W>{wire:W,next_id:u64}
impl<W:Wire> Client<W>{
    pub fn new(wire:W)->Self{Self{wire,next_id:0}}
    pub fn into_wire(self)->W{self.wire}
    fn id(&mut self)->Result<u64,Error>{
        self.next_id=self.next_id.checked_add(1).ok_or(Error::Protocol)?;Ok(self.next_id)
    }
    fn emit(&mut self,id:u64,method:&str,params:Value)->Result<(),Error>{
        let body=json!({"id":id,"method":method,"params":params}).to_string();
        if body.len()>MAX_MESSAGE{return Err(Error::Oversize);}
        self.wire.send(&body)
    }
    fn command(&mut self,method:&str,params:Value,timeout:Duration)->Result<Value,Error>{
        if timeout.is_zero(){return Err(Error::Timeout);}
        let id=self.id()?;self.emit(id,method,params)?;
        let deadline=Instant::now()+timeout;
        // Unsolicited event floods are bounded independently of elapsed time.
        for _ in 0..4096{
            let Some(remaining)=deadline.checked_duration_since(Instant::now()).filter(|x|!x.is_zero())else{return Err(Error::Timeout);};
            let Some(raw)=self.wire.receive(remaining)?else{return Err(Error::Timeout);};
            if raw.len()>MAX_MESSAGE{return Err(Error::Oversize);}
            let Ok(v)=serde_json::from_str::<Value>(&raw)else{continue;};
            if v.get("method").and_then(Value::as_str)==Some("Page.javascriptDialogOpening"){
                // Unknown native dialogs are never auto-accepted (D126).
                let dismiss=self.id()?;self.emit(dismiss,"Page.handleJavaScriptDialog",json!({"accept":false}))?;
                continue;
            }
            if v.get("id").and_then(Value::as_u64)!=Some(id){continue;}
            if v.get("error").is_some(){return Err(Error::Denied);}
            return v.get("result").cloned().ok_or(Error::Protocol);
        }
        Err(Error::Protocol)
    }
    pub(crate) fn open_sku_side(&mut self)->Result<(),Error>{
        let url=serde_json::to_string(SKU_SIDE_URL).map_err(|_|Error::Protocol)?;
        let expression=format!("(() => {{ window.open({}, '_blank'); return JSON.stringify({{requested:true}}); }})()",url);
        let r=self.command("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"userGesture":true}),Duration::from_secs(5))?;
        if r.get("exceptionDetails").is_some(){return Err(Error::Denied);}
        Ok(())
    }
    pub fn enable_page(&mut self)->Result<(),Error>{
        self.command("Page.enable",json!({}),Duration::from_secs(5))?;Ok(())
    }
    pub(crate) fn reload(&mut self)->Result<(),Error>{
        self.command("Page.reload",json!({"ignoreCache":false}),Duration::from_secs(5))?;Ok(())
    }
    /// Private to the DOM adapter: no public arbitrary script execution API.
    pub(crate) fn evaluate(&mut self,expression:&str,timeout:Duration)->Result<Value,Error>{
        let r=self.command("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"awaitPromise":true}),timeout)?;
        if r.get("exceptionDetails").is_some(){return Err(Error::Denied);}
        let value=r.pointer("/result/value").and_then(Value::as_str).ok_or(Error::Protocol)?;
        serde_json::from_str(value).map_err(|_|Error::Protocol)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use std::collections::VecDeque;
    struct Wire{sent:Vec<Value>,incoming:VecDeque<String>}
    impl super::Wire for Wire{
        fn send(&mut self,msg:&str)->Result<(),Error>{self.sent.push(serde_json::from_str(msg).unwrap());Ok(())}
        fn receive(&mut self,_:Duration)->Result<Option<String>,Error>{Ok(self.incoming.pop_front())}
    }
    #[test]fn select_only_owned_loopback_main_wms_target(){
        let entries=json!([
            {"type":"page","url":format!("{CONFIRM_URL}#d167-sku-readonly"),"webSocketDebuggerUrl":"ws://127.0.0.1:1234/devtools/page/sku"},
            {"type":"page","url":CONFIRM_URL,"webSocketDebuggerUrl":"ws://127.0.0.1:1234/devtools/page/main"},
            {"type":"page","url":CONFIRM_URL,"webSocketDebuggerUrl":"ws://other:1234/devtools/page/fake"}
        ]);
        assert_eq!(select_target(&serde_json::to_vec(&entries).unwrap(),1234).unwrap().path(),"/devtools/page/main");
        assert_eq!(select_target(&serde_json::to_vec(&entries).unwrap(),4321),Err(Error::InvalidTarget));
        assert!(!confirm_url(&format!("{CONFIRM_URL}evil")));
    }
    #[test]fn command_matches_id_and_dismisses_unknown_dialog(){
        let incoming=[json!({"method":"Page.javascriptDialogOpening","params":{}}),
            json!({"id":2,"result":{}}),json!({"id":1,"result":{"result":{"value":"{\"ready\":true}"}}})]
            .into_iter().map(|v|v.to_string()).collect();
        let mut c=Client::new(Wire{sent:vec![],incoming});
        assert_eq!(c.evaluate("synthetic",Duration::from_secs(1)).unwrap()["ready"],true);
        let wire=c.into_wire();
        assert_eq!(wire.sent[1]["method"],"Page.handleJavaScriptDialog");
        assert_eq!(wire.sent[1]["params"]["accept"],false);
    }
    #[test]fn error_or_missing_response_is_never_success(){
        let mut c=Client::new(Wire{sent:vec![],incoming:[json!({"id":1,"error":{"code":1}}).to_string()].into()});
        assert_eq!(c.evaluate("synthetic",Duration::from_secs(1)),Err(Error::Denied));
        assert_eq!(c.evaluate("synthetic",Duration::from_secs(1)),Err(Error::Timeout));
    }
}
