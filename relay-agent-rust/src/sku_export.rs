//! v195 D167SkuBrowserExport/DirectExport. Dedicated owned side page only.
//! No auth material is persisted, logged, or sent to the Inventory Worker.
use crate::cdp::{self,Wire};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{collections::{BTreeMap,HashMap,HashSet},time::{Duration,Instant}};
pub(crate) const HOST:&str="api-supra.winmart.vn";
const SIGN_PATH:&str="/api/v1/report/stock/exportBinStocks";
pub(crate) const EXPORT_PATH:&str="/sft3-hy1/api/v1/report/stock/exportBinStocks?FromWH=true&Content=&ClientCode=WIN&WhCode=HY1&WarehouseSiteId=1291&PickupMethod=&IsConsign=false";
const ALLOWED:[&str;9]=["authorization","token","apisid","appid","sid","scid","usid","warehouse","x-geo-region"];
pub(crate) struct Headers(BTreeMap<String,String>);
impl Drop for Headers{
    fn drop(&mut self){for v in self.0.values_mut(){unsafe{for b in v.as_bytes_mut(){std::ptr::write_volatile(b,0);}}}}
}
impl Headers{
    fn new()->Self{Self(BTreeMap::new())}
    fn insert(&mut self,name:&str,value:&str){
        let name=name.to_ascii_lowercase();
        if !ALLOWED.contains(&name.as_str())||value.trim().is_empty()||value.len()>16384||
            !value.bytes().all(|b|b>=32&&b<127){return;}
        if let Some(mut old)=self.0.insert(name,value.into()){
            unsafe{for b in old.as_bytes_mut(){std::ptr::write_volatile(b,0);}}
        }
    }
    fn copy(&mut self,src:Option<&Value>){
        if let Some(src)=src.and_then(Value::as_object){for (k,v) in src{if let Some(v)=v.as_str(){self.insert(k,v);}}}
    }
    fn auth(&self)->bool{self.0.contains_key("authorization")||self.0.contains_key("token")}
    pub(crate) fn iter(&self)->impl Iterator<Item=(&str,&str)>{self.0.iter().map(|(k,v)|(k.as_str(),v.as_str()))}
}
#[derive(Default)]
struct Observe{seen:HashSet<String>,early:HashMap<String,Headers>,denied:HashSet<String>}
impl Observe{
    fn event(&mut self,v:&Value,out:&mut Headers){
        let args=&v["params"];let Some(id)=args["requestId"].as_str().filter(|s|!s.is_empty()&&s.len()<=200)else{return;};
        if self.denied.contains(id){return;}
        match v["method"].as_str(){
            Some("Network.requestWillBeSent")=>{
                if !args["request"]["url"].as_str().is_some_and(|u|u.starts_with("https://api-supra.winmart.vn/")){
                    if self.denied.len()<4096{self.denied.insert(id.into());}
                    self.seen.remove(id);self.early.remove(id);return;
                }
                if self.seen.len()>=4096&&!self.seen.contains(id){return;}
                self.seen.insert(id.into());out.copy(args["request"].get("headers"));
                if let Some(p)=self.early.remove(id){for (k,v) in p.iter(){out.insert(k,v);}}
            },
            Some("Network.requestWillBeSentExtraInfo")=>{
                if self.seen.contains(id){out.copy(args.get("headers"));}
                else if self.early.len()<128{let mut p=Headers::new();p.copy(args.get("headers"));self.early.insert(id.into(),p);}
            },
            _=>{}
        }
    }
}
// Preserve early Network events while waiting for reload's reply.
// Only the separately owned side socket uses short idle receive deadlines.
pub(crate) fn capture(w:&mut impl Wire,mut still:impl FnMut()->bool,deadline:Instant)->Result<Headers,cdp::Error>{
    let mut out=Headers::new();let mut observe=Observe::default();let mut first=None;
    for (id,method,params) in [(1,"Network.enable",json!({})),(2,"Page.reload",json!({"ignoreCache":false}))]{
        if !still(){return Err(cdp::Error::Denied);}
        if Instant::now()>=deadline{return Err(cdp::Error::Timeout);}
        w.send(&json!({"id":id,"method":method,"params":params}).to_string())?;
        let end=deadline.min(Instant::now()+Duration::from_secs(5));
        loop{
            if !still(){return Err(cdp::Error::Denied);}
            let remaining=end.checked_duration_since(Instant::now()).filter(|d|!d.is_zero()).ok_or(cdp::Error::Timeout)?;
            let Some(raw)=w.receive(remaining.min(Duration::from_millis(1600)))?else{continue;};
            let v:Value=serde_json::from_str(&raw).map_err(|_|cdp::Error::Protocol)?;
            observe.event(&v,&mut out);if out.auth()&&first.is_none(){first=Some(Instant::now());}
            if v["id"].as_i64()==Some(id){if v.get("error").is_some()||v.get("result").is_none(){return Err(cdp::Error::Denied);}break;}
        }
    }
    loop{
        if !still(){return Err(cdp::Error::Denied);}
        let end=first.map(|t|t+Duration::from_millis(1800)).unwrap_or(deadline).min(deadline);
        let Some(left)=end.checked_duration_since(Instant::now()).filter(|d|!d.is_zero())else{break;};
        if let Some(raw)=w.receive(left.min(Duration::from_millis(1600)))?{
            let v:Value=serde_json::from_str(&raw).map_err(|_|cdp::Error::Protocol)?;
            observe.event(&v,&mut out);if out.auth()&&first.is_none(){first=Some(Instant::now());}
        }
    }
    if out.auth()&&still(){Ok(out)}else{Err(cdp::Error::Denied)}
}
// Fixed source protocol, short per-request key; no new crate.
pub(crate) fn signature(a:&str,b:&str,ms:i64)->String{
    let key=format!("910{ms}{b}");
    let mut ipad=[0x36u8;64];let mut opad=[0x5cu8;64];
    for (i,x) in key.bytes().enumerate(){ipad[i]^=x;opad[i]^=x;}
    let mut inner=Sha256::new();inner.update(ipad);inner.update(format!("{a}|{SIGN_PATH}"));
    let mut outer=Sha256::new();outer.update(opad);outer.update(inner.finalize());
    format!("910{:x}",outer.finalize())
}
#[cfg(test)]
mod tests{
    use super::*;
    use std::collections::VecDeque;
    struct Side(VecDeque<String>);
    impl Wire for Side{
        fn send(&mut self,_:&str)->Result<(),cdp::Error>{Ok(())}
        fn receive(&mut self,_:Duration)->Result<Option<String>,cdp::Error>{
            if self.0.is_empty(){std::thread::sleep(Duration::from_millis(10));}
            Ok(self.0.pop_front())
        }
    }
    #[test]fn expired_or_revoked_side_never_sends_cdp(){
        struct NoWire;
        impl Wire for NoWire{
            fn send(&mut self,_:&str)->Result<(),cdp::Error>{panic!("unexpected CDP send")}
            fn receive(&mut self,_:Duration)->Result<Option<String>,cdp::Error>{panic!("unexpected CDP read")}
        }
        assert!(matches!(capture(&mut NoWire,||true,Instant::now()),Err(cdp::Error::Timeout)));
        assert!(matches!(capture(&mut NoWire,||false,Instant::now()+Duration::from_secs(5)),Err(cdp::Error::Denied)));
    }
    #[test]fn replay_before_reload_reply_and_no_foreign_headers(){
        let mut w=Side([
            json!({"id":1,"result":{}}),
            json!({"method":"Network.requestWillBeSentExtraInfo","params":{"requestId":"a","headers":{"authorization":"SYNTHETIC","cookie":"NO"}}}),
            json!({"method":"Network.requestWillBeSent","params":{"requestId":"a","request":{"url":"https://api-supra.winmart.vn/test","headers":{}}}}),
            json!({"method":"Network.requestWillBeSent","params":{"requestId":"b","request":{"url":"https://api-supra.winmart.vn.invalid/test","headers":{"authorization":"FOREIGN"}}}}),
            json!({"id":2,"result":{}})
        ].into_iter().map(|v|v.to_string()).collect());
        let result=capture(&mut w,||true,Instant::now()+Duration::from_secs(3)).unwrap();
        assert_eq!(result.iter().collect::<Vec<_>>(),vec![("authorization","SYNTHETIC")]);
    }
    #[test]fn exact_side_target_and_signature(){
        let row=|url:&str,ws:&str|json!({"type":"page","url":url,"webSocketDebuggerUrl":ws});
        let main=row(cdp::CONFIRM_URL,"ws://127.0.0.1:1234/devtools/page/main");
        let side=row(cdp::SKU_SIDE_URL,"ws://127.0.0.1:1234/devtools/page/side");
        assert_eq!(cdp::select_sku_target(&serde_json::to_vec(&json!([main,side.clone()])).unwrap(),1234).unwrap().path(),"/devtools/page/side");
        assert!(cdp::select_sku_target(&serde_json::to_vec(&json!([side.clone(),side])).unwrap(),1234).is_err());
        assert_eq!(signature("abcdefghij","wxyz",1796600000000),"910e7193fa3d8791f480778360112db847ecdadf71b898f8610c6d4cbe5b8d4dc99");
    }
}
