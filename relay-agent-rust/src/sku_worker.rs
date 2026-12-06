//! D167 SKU Worker wire adapter, using the existing D168 route only.
//! Runtime must supply a fresh authenticated token and verify PRIMARY/lease
//! before reserve or manual-start. No automatic mutation retries.
use crate::sku_publish::{Error,Worker};
use serde_json::Value;
pub const HOST:&str="inventory.supra.cc.cd";
pub const USER_AGENT:&str="Agent-Auto-Confirm-Pick-Pack/D168";
pub const TIMEOUT_MS:u32=30_000;
pub const MAX_REQUEST:usize=500_000;
pub const MAX_RESPONSE:usize=2*1024*1024;
fn encode(s:&str)->String{
    const HEX:&[u8;16]=b"0123456789ABCDEF";
    let mut out=String::new();
    for b in s.bytes(){
        if b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b'.'|b'~'){out.push(b as char);}
        else{out.push('%');out.push(HEX[(b>>4)as usize]as char);out.push(HEX[(b&15)as usize]as char);}
    }
    out
}
pub struct Request{
    pub method:&'static str,pub path:String,pub body:Vec<u8>,
}
fn field<'a>(v:&'a Value,k:&str)->Result<&'a str,Error>{
    v.get(k).and_then(Value::as_str).filter(|s|!s.trim().is_empty()).ok_or(Error::WorkerRejected)
}
pub fn request(operation:&'static str,data:&Value)->Result<Request,Error>{
    if !data.is_object(){return Err(Error::WorkerRejected);}
    let mut path=format!("/api/agent/d167/skus/{operation}");
    match operation{
        "schedule"|"status"=>{
            path.push_str("?day_vn=");path.push_str(&encode(field(data,"day_vn")?));
            if operation=="schedule"{path.push_str("&schedule_profile=E140_6");}
            else{path.push_str("&slot=");path.push_str(&encode(field(data,"slot")?));}
            Ok(Request{method:"GET",path,body:vec![]})
        },
        "reserve"|"manual-start"|"abort"|"claim"|"stage"|"preview"|"publish"=>{
            let body=serde_json::to_vec(data).map_err(|_|Error::WorkerRejected)?;
            if body.len()>MAX_REQUEST{return Err(Error::WorkerRejected);}
            Ok(Request{method:"POST",path,body})
        },
        _=>Err(Error::WorkerRejected),
    }
}
pub trait Wire{
    fn send(&mut self,request:&Request,token:&str)->Result<(u16,Vec<u8>),Error>;
}
/// The production implementation must check current PRIMARY before token
/// refresh, then refresh the SKU lease for exactly the supplied generation.
/// None is used for other operations, which still require a fresh token.
/// The token must be obtained anew for every operation; never cache it here.
pub trait SessionProof{
    fn prepare(&mut self,primary_generation:Option<&str>)->Result<String,Error>;
}
pub struct Client<W,P>{pub wire:W,pub proof:P}
impl<W:Wire,P:SessionProof> Worker for Client<W,P>{
    fn send(&mut self,operation:&'static str,data:&Value)->Result<Value,Error>{
        let req=request(operation,data)?;
        let generation=if matches!(operation,"reserve"|"manual-start"){
            Some(field(data,"generation")?)
        }else{None};
        let token=self.proof.prepare(generation)?;
        if token.is_empty()||!token.bytes().all(|b|b.is_ascii_graphic()){
            return Err(Error::WorkerRejected);
        }
        let (status,body)=self.wire.send(&req,&token)?;
        if !(200..300).contains(&status){return Err(Error::WorkerHttp(status));}
        if body.len()>MAX_RESPONSE{return Err(Error::WorkerRejected);}
        let value:Value=serde_json::from_slice(&body).map_err(|_|Error::WorkerRejected)?;
        if !value.is_object()||value.get("error").is_some_and(|v|!v.is_null()&&v.as_str()!=Some("")){
            return Err(Error::WorkerRejected);
        }
        Ok(value)
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    use serde_json::json;
    struct Proof{calls:Vec<Option<String>>,allow:bool}
    impl SessionProof for Proof{
        fn prepare(&mut self,g:Option<&str>)->Result<String,Error>{
            self.calls.push(g.map(str::to_owned));
            if !self.allow{return Err(Error::WorkerRejected);}
            Ok("synthetic-token".into())
        }
    }
    struct Fake{calls:usize,status:u16,body:Vec<u8>}
    impl Wire for Fake{
        fn send(&mut self,_:&Request,token:&str)->Result<(u16,Vec<u8>),Error>{
            assert_eq!(token,"synthetic-token");self.calls+=1;
            Ok((self.status,self.body.clone()))
        }
    }
    fn client()->Client<Fake,Proof>{
        Client{wire:Fake{calls:0,status:200,body:br#"{"status":"RESERVED"}"#.to_vec()},
            proof:Proof{calls:vec![],allow:true}}
    }
    #[test]fn exact_read_routes_and_no_body(){
        let r=request("schedule",&json!({"day_vn":"2026-12-06"})).unwrap();
        assert_eq!(r.method,"GET");assert!(r.body.is_empty());
        assert_eq!(r.path,"/api/agent/d167/skus/schedule?day_vn=2026-12-06&schedule_profile=E140_6");
        let r=request("status",&json!({"day_vn":"2026-12-06","slot":"a&b"})).unwrap();
        assert!(r.path.ends_with("&slot=a%26b"));
        assert!(request("unknown",&json!({})).is_err());
    }
    #[test]fn primary_proof_required_before_reserve_or_manual(){
        let mut c=client();
        assert!(c.send("reserve",&json!({})).is_err());
        assert_eq!(c.wire.calls,0);assert!(c.proof.calls.is_empty());
        c.proof.allow=false;
        assert!(c.send("manual-start",&json!({"generation":"g"})).is_err());
        assert_eq!(c.wire.calls,0);
        c.proof.allow=true;
        assert!(c.send("reserve",&json!({"generation":"g"})).is_ok());
        assert!(c.send("status",&json!({"day_vn":"2026-12-06","slot":"INITIAL_05"})).is_ok());
        assert_eq!(c.proof.calls,vec![Some("g".into()),Some("g".into()),None]);
        assert_eq!(c.wire.calls,2);
    }
    #[test]fn failed_or_malformed_response_never_retries_mutation(){
        let mut c=client();c.wire.status=503;
        assert_eq!(c.send("publish",&json!({})),Err(Error::WorkerHttp(503)));
        assert_eq!(c.wire.calls,1);
        c.wire.status=200;c.wire.body=br#"{"error":"denied"}"#.to_vec();
        assert_eq!(c.send("publish",&json!({})),Err(Error::WorkerRejected));
        assert_eq!(c.wire.calls,2);
        c.wire.body=b"[]".to_vec();
        assert_eq!(c.send("publish",&json!({})),Err(Error::WorkerRejected));
        assert_eq!(c.wire.calls,3);
    }
    #[test]fn oversized_mutation_rejected_before_token_or_network(){
        let mut c=client();
        assert!(c.send("stage",&json!({"items":"x".repeat(MAX_REQUEST)})).is_err());
        assert_eq!(c.wire.calls,0);assert!(c.proof.calls.is_empty());
    }
}
