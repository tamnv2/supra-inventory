//! Typed WMS scan evidence. A malformed or absent DOM payload is a
//! technical error, never a Picker NOT_FOUND. Source v195 SearchMany.
use crate::cdp::Error;
use serde_json::Value;
use std::collections::BTreeMap;
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Row{pub candidates:Vec<String>,pub selectable:Vec<String>,pub confirmed:Vec<String>}
impl Row{
    pub fn unselectable(&self)->bool{self.candidates.len()==1&&!self.selectable.contains(&self.candidates[0])}
    pub fn already_confirmed(&self)->bool{self.unselectable()&&self.confirmed.len()==1&&self.confirmed[0]==self.candidates[0]}
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Search{pub rows:BTreeMap<String,Row>,pub all_codes:usize,pub fingerprint:String,pub clicked:bool,pub reloaded:bool}
pub fn valid_code(code:&str,term:&str)->bool{
    code.strip_prefix("PL").is_some_and(|x|!x.is_empty()&&x.bytes().all(|b|b.is_ascii_digit()))&&code.ends_with(term)
}
impl Search{
    pub fn parse(v:&Value,terms:&[String])->Result<Self,Error>{
        let count=v.get("allCodeCount").and_then(Value::as_u64).and_then(|n|usize::try_from(n).ok()).ok_or(Error::Protocol)?;
        let fp=v.get("domFingerprint").and_then(Value::as_str).filter(|x|!x.is_empty()).ok_or(Error::Protocol)?;
        let mut rows=BTreeMap::new();
        for term in terms{
            let codes=|k:&str|->Result<Vec<String>,Error>{
                let a=v.get(k).and_then(|x|x.get(term)).and_then(Value::as_array).ok_or(Error::Protocol)?;
                if a.len()>count||a.len()>100{return Err(Error::Protocol);}
                let mut out=Vec::new();
                for x in a{
                    let s=x.as_str().filter(|s|valid_code(s,term)).ok_or(Error::Protocol)?;
                    if out.iter().any(|v|v==s){return Err(Error::Protocol);}
                    out.push(s.into());
                }
                Ok(out)
            };
            let candidates=codes("candidates")?;let selectable=codes("selectable")?;let confirmed=codes("alreadyConfirmed")?;
            if selectable.iter().chain(confirmed.iter()).any(|s|!candidates.contains(s))||
                confirmed.iter().any(|s|selectable.contains(s)){return Err(Error::Protocol);}
            rows.insert(term.clone(),Row{candidates,selectable,confirmed});
        }
        Ok(Self{rows,all_codes:count,fingerprint:fp.into(),clicked:false,reloaded:false})
    }
    pub fn retry(&self)->bool{
        !self.rows.values().any(|r|r.candidates.len()>1)&&self.rows.values().any(|r|r.candidates.is_empty()||r.unselectable()&&!r.already_confirmed())
    }
    pub fn unselectable_only(&self)->bool{
        self.rows.values().all(|r|r.candidates.len()==1)&&self.rows.values().any(Row::unselectable)
    }
}
#[cfg(test)]
mod tests{
    use super::*;use serde_json::json;
    #[test]fn empty_table_is_distinct_from_malformed_scan(){
        let terms=vec!["123".into()];
        let v=json!({"allCodeCount":0,"domFingerprint":"0:","candidates":{"123":[]},"selectable":{"123":[]},"alreadyConfirmed":{"123":[]}});
        let s=Search::parse(&v,&terms).unwrap();assert_eq!(s.all_codes,0);assert!(s.retry());
        assert!(Search::parse(&json!({"allCodeCount":99}),&terms).is_err());
    }
    #[test]fn same_row_confirmation_is_positive_proof(){
        let terms=vec!["123".into()];
        let v=json!({"allCodeCount":1,"domFingerprint":"1:PL123","candidates":{"123":["PL123"]},"selectable":{"123":[]},"alreadyConfirmed":{"123":["PL123"]}});
        let s=Search::parse(&v,&terms).unwrap();assert!(s.rows["123"].already_confirmed());assert!(!s.retry());
    }
}
