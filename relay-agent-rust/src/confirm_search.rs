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
/// v195 Program.cs TryParseManualPicklistQueries and E103 manual search.
/// Terms are comma-separated suffixes; duplicates do not count twice.
pub fn manual_terms(raw:&str)->Option<Vec<String>>{
    let mut terms=Vec::new();
    for part in raw.split(',').map(str::trim).filter(|s|!s.is_empty()){
        if !(3..=20).contains(&part.len())||!part.bytes().all(|b|b.is_ascii_digit()){return None;}
        if !terms.iter().any(|t|t==part){terms.push(part.to_owned());}
        if terms.len()>10{return None;}
    }
    if terms.is_empty(){None}else{Some(terms)}
}
#[derive(Debug,PartialEq,Eq)]
pub struct ManualSelection{
    pub codes:Vec<String>,pub overflow:bool,pub missing:usize,pub ambiguous:usize,pub auto:Option<String>,
}
pub fn manual_selection(search:&Search,terms:&[String])->Option<ManualSelection>{
    if terms.is_empty()||terms.len()>10{return None;}
    let mut codes=std::collections::BTreeSet::new();
    let mut missing=0;let mut ambiguous=0;
    for term in terms{
        let row=search.rows.get(term)?;
        if row.candidates.is_empty(){missing+=1;}
        if row.candidates.len()>1{ambiguous+=1;}
        for code in &row.candidates{
            if !valid_code(code,term){return None;}
            codes.insert(code.clone());
        }
    }
    let overflow=codes.len()>50;
    let codes:Vec<_>=codes.into_iter().take(50).collect();
    let auto=if !overflow&&missing==0&&ambiguous==0&&codes.len()==1{Some(codes[0].clone())}else{None};
    Some(ManualSelection{codes,overflow,missing,ambiguous,auto})
}
/// ConfirmExact path is separate from PDA rate/queue policy, like v195.
/// The caller owns the current session and the protected browser, including
/// a fresh session fence before any final-click attempt. Never replay a click
/// after an uncertain response; only use exact read-only proof.
pub fn manual_confirm_one(web:&mut dyn crate::confirm_pipeline::Web,code:&str,
    token:&mut dyn FnMut()->String,fence:&mut dyn FnMut()->bool)->&'static str{
    let Some(suffix)=code.strip_prefix("PL")else{return "EXACT_CODE_NOT_RESOLVED";};
    if !valid_code(code,suffix)||suffix.len()>32{return "EXACT_CODE_NOT_RESOLVED";}
    if !fence(){return "WMS_SESSION_REQUIRED";}
    let Ok(search)=web.search_exact(&[suffix.to_owned()])else{return "WMS_CONFIRM_RESPONSE_MISSING";};
    let Some(row)=search.rows.get(suffix)else{return "WMS_CONFIRM_RESPONSE_MISSING";};
    if row.candidates.is_empty(){return "NOT_FOUND";}
    if row.candidates.len()!=1||row.candidates[0]!=code{return "AMBIGUOUS_PICKLIST";}
    if row.unselectable(){return if row.already_confirmed(){"ALREADY_CONFIRMED"}else{"PICKLIST_NOT_READY"};}
    if !fence(){return "WMS_SESSION_REQUIRED";}
    let result=web.confirm(&[code.to_owned()],3500,true,token,fence);
    if crate::confirm_policy::missing_result_after_click_requires_readback(
        result.evidence==crate::browser_dom::ClickEvidence::FinalClicked,result.result,1)&&fence()&&web.readback(code,suffix){"ALREADY_CONFIRMED"}
    else{result.result}
}
#[cfg(test)]
mod tests{
    use super::*;use serde_json::json;
    #[test]fn manual_search_parser_and_global_unique_selection(){
        assert_eq!(manual_terms("123, 456,123, ,").unwrap(),vec!["123","456"]);
        assert!(manual_terms("PL123").is_none());assert!(manual_terms("12").is_none());
        assert!(manual_terms("123,456,789,001,002,003,004,005,006,007,008").is_none());
        let terms=manual_terms("123,456").unwrap();
        let mut s=Search{rows:BTreeMap::from([
            ("123".into(),Row{candidates:vec!["PL123".into()],selectable:vec!["PL123".into()],confirmed:vec![]}),
            ("456".into(),Row{candidates:vec![],selectable:vec![],confirmed:vec![]})]),
            all_codes:1,fingerprint:"synthetic".into(),clicked:false,reloaded:false};
        assert_eq!(manual_selection(&s,&terms).unwrap().auto,None);
        assert_eq!(manual_selection(&s,&terms[..1]).unwrap().auto,Some("PL123".into()));
        s.rows.get_mut("123").unwrap().candidates.push("PL9123".into());
        assert_eq!(manual_selection(&s,&terms[..1]).unwrap().auto,None);
        assert_eq!(manual_selection(&s,&terms[..1]).unwrap().codes,vec!["PL123","PL9123"]);
    }
    #[test]fn manual_mutation_fence_and_uncertain_readback_never_reclick(){
        use crate::browser_dom::{BulkResult,ClickEvidence};
        struct Web{clicks:usize,reads:usize,evidence:ClickEvidence}
        impl crate::confirm_pipeline::Web for Web{
            fn search(&mut self,_:&[String])->Result<Search,()>{
                Ok(Search{rows:BTreeMap::from([("123".into(),Row{candidates:vec!["PL123".into()],
                    selectable:vec!["PL123".into()],confirmed:vec![]})]),all_codes:1,fingerprint:"synthetic".into(),clicked:false,reloaded:false})
            }
            fn confirm(&mut self,_:&[String],_:u64,_:bool,_:&mut dyn FnMut()->String,f:&mut dyn FnMut()->bool)->BulkResult{
                assert!(f());self.clicks+=1;BulkResult{result:"WMS_CONFIRM_RESPONSE_MISSING",evidence:self.evidence,recovery_reloaded:false,should_ack:true}
            }
            fn readback(&mut self,_:&str,_:&str)->bool{self.reads+=1;true}
        }
        let mut w=Web{clicks:0,reads:0,evidence:ClickEvidence::FinalClicked};
        assert_eq!(manual_confirm_one(&mut w,"PL123",&mut ||"test".into(),&mut ||false),"WMS_SESSION_REQUIRED");
        assert_eq!(w.clicks,0);
        assert_eq!(manual_confirm_one(&mut w,"PL123",&mut ||"test".into(),&mut ||true),"ALREADY_CONFIRMED");
        assert_eq!((w.clicks,w.reads),(1,1));
        w.evidence=ClickEvidence::Unknown;
        assert_eq!(manual_confirm_one(&mut w,"PL123",&mut ||"test".into(),&mut ||true),"WMS_CONFIRM_RESPONSE_MISSING");
        assert_eq!((w.clicks,w.reads),(2,1));
    }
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
