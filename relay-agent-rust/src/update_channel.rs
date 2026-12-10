//! Independent v2.x update channel and exact release asset policy.
//! Never accept the v195 integer-tag channel or legacy inventory-channel.
//! The manifest carries hashes/lengths, not arbitrary URLs or trust pins.
pub const TAG_PREFIX:&str="relay-agent-rust-v";
pub const CHANNEL:&str="agent-rust-v2";
#[derive(Clone,Copy,Debug,PartialEq,Eq,PartialOrd,Ord)]
pub struct Version{pub major:u32,pub minor:u32,pub patch:u32}
impl Version{
    pub const CURRENT:Self=Self{major:2,minor:0,patch:1};
    pub fn number(self)->String{format!("{}.{}.{}",self.major,self.minor,self.patch)}
    pub fn tag(self)->String{format!("{TAG_PREFIX}{}",self.number())}
    pub fn parse_tag(tag:&str)->Option<Self>{
        let text=tag.strip_prefix(TAG_PREFIX)?;
        let mut parts=text.split('.');
        fn parse(part:&str)->Option<u32>{
            if part.is_empty() || !part.bytes().all(|b|b.is_ascii_digit()) ||
                (part.len()>1 && part.starts_with('0')) {return None;}
            part.parse().ok()
        }
        let version=Self{major:parse(parts.next()?)?,minor:parse(parts.next()?)?,patch:parse(parts.next()?)?};
        if parts.next().is_some() || version.major!=2 {None}else{Some(version)}
    }
}
pub fn candidate(channel:&str,tag:&str,declared:Version,current:Version)->Option<Version>{
    if channel!=CHANNEL || current.major!=2 {return None;}
    let parsed=Version::parse_tag(tag)?;
    if parsed==declared && parsed>current {Some(parsed)}else{None}
}
pub const SETUP_ASSET:&str="supra-agent-setup.exe";
pub const PAYLOAD_ASSET:&str="agent-rust-payload.zip";
pub const MANIFEST_ASSET:&str="agent-rust-latest.json";
pub const MANIFEST_MAX:u64=64*1024;
pub const SETUP_MAX:u64=64*1024*1024;
pub const PAYLOAD_MAX:u64=1024*1024*1024;
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub enum Asset{Manifest,VersionManifest(Version),Setup(Version),Payload(Version)}
impl Asset{
    pub fn path(self)->String{
        let(tag,name)=match self{
            Self::Manifest=>(CHANNEL.to_owned(),MANIFEST_ASSET),
            Self::VersionManifest(v)=>(v.tag(),MANIFEST_ASSET),
            Self::Setup(v)=>(v.tag(),SETUP_ASSET),Self::Payload(v)=>(v.tag(),PAYLOAD_ASSET)
        };
        format!("/tamnv2/supra-inventory/releases/download/{tag}/{name}")
    }
    pub fn url(self)->String{format!("https://github.com{}",self.path())}
}
/// Every original URL is generated locally. GitHub's CDN gets only an
/// anonymous GET; no credential, arbitrary host or cross-channel path.
pub fn download_target(asset:Asset,url:&str,redirected:bool)->Option<(&str,&str)>{
    if url.len()>16_384||url.bytes().any(|b|b<=32||b>=127||matches!(b,b'\\'|b'#')){return None;}
    let rest=url.strip_prefix("https://")?;
    let slash=rest.find('/')?;let(host,path)=rest.split_at(slash);
    if host=="github.com"&&path==asset.path(){return Some((host,path));}
    if redirected&&matches!(host,"release-assets.githubusercontent.com"|"objects.githubusercontent.com")&&path.len()>1{return Some((host,path));}
    None
}
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct Manifest{pub version:Version,pub source:String,pub setup_sha256:String,pub setup_bytes:u64,pub payload_sha256:String,pub payload_bytes:u64,pub release_notes:Vec<String>}
fn release_notes(v:&serde_json::Value)->Vec<String>{
    let Some(notes)=v.get("release_notes").and_then(serde_json::Value::as_array)else{return vec![];};
    notes.iter().filter_map(|v|v.as_str()).filter_map(|note|{
        // v195: flatten controls, trim, at most 180 characters and five notes.
        // Also remove bidi controls so the signed notes cannot disguise UI text.
        let s:String=note.chars().map(|c|if c.is_control()||matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'){' '}else{c}).collect();
        let s:String=s.trim().chars().take(180).collect();
        (!s.trim().is_empty()).then_some(s)
    }).take(5).collect()
}
fn hex(s:&str,n:usize)->bool{s.len()==n&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))}
impl Manifest{
    /// Only strictly newer v2 packages can be staged. Equal is up-to-date;
    /// a lower version is rejected, not a prompt to downgrade.
    pub fn parse(bytes:&[u8],current:Version)->Result<Option<Self>,&'static str>{
        if current.major!=2{return Err("UPDATE_MANIFEST_INVALID");}
        let m=Self::decode(bytes)?;
        if m.version<current{return Err("UPDATE_VERSION_REJECTED");}
        if m.version==current{return Ok(None);}
        Ok(Some(m))
    }
    pub(crate) fn decode(bytes:&[u8])->Result<Self,&'static str>{
        if bytes.len()as u64>MANIFEST_MAX{return Err("UPDATE_MANIFEST_INVALID");}
        let v:serde_json::Value=serde_json::from_slice(bytes).map_err(|_|"UPDATE_MANIFEST_INVALID")?;
        let field=|k:&str|v.get(k).and_then(serde_json::Value::as_str).ok_or("UPDATE_MANIFEST_INVALID");
        let size=|k:&str,max:u64|v.get(k).and_then(serde_json::Value::as_u64).filter(|n|*n>0&&*n<=max).ok_or("UPDATE_MANIFEST_INVALID");
        if v.get("schema_version").and_then(serde_json::Value::as_u64)!=Some(1)||field("channel")?!=CHANNEL{return Err("UPDATE_MANIFEST_INVALID");}
        let version=Version::parse_tag(field("tag")?).ok_or("UPDATE_MANIFEST_INVALID")?;
        if version.number()!=field("version")?{return Err("UPDATE_VERSION_REJECTED");}
        let source=field("source")?;let setup=field("setup_sha256")?;let payload=field("payload_sha256")?;
        if !hex(source,40)||!hex(setup,64)||!hex(payload,64){return Err("UPDATE_MANIFEST_INVALID");}
        let setup_bytes=size("setup_size_bytes",SETUP_MAX)?;let payload_bytes=size("payload_size_bytes",PAYLOAD_MAX)?;
        Ok(Self{version,source:source.into(),setup_sha256:setup.into(),setup_bytes,payload_sha256:payload.into(),payload_bytes,release_notes:release_notes(&v)})
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn no_cross_channel_or_downgrade(){
        let current=Version{major:2,minor:0,patch:0};
        let newer=Version{major:2,minor:0,patch:1};
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.1",newer,current),Some(newer));
        assert_eq!(candidate("legacy","relay-agent-rust-v2.0.1",newer,current),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-v195",newer,current),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-v200",newer,current),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.0",current,newer),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.1",newer,newer),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.1",current,current),None);
        for invalid in ["relay-agent-rust-v3.0.0","relay-agent-rust-v2.00.1",
            "relay-agent-rust-v2.0.1-beta","relay-agent-rust-v2.0.1.1","relay-agent-rust-v2.+1.0"]{
            assert_eq!(Version::parse_tag(invalid),None);
        }
    }
    #[test]
    fn manifest_requires_disjoint_tag_exact_lengths_and_no_downgrade(){
        use serde_json::json;
        let current=Version::CURRENT;
        assert_eq!(current.number(),env!("CARGO_PKG_VERSION"));
        let next=Version{patch:current.patch+1,..current};
        let mut m=json!({"schema_version":1,"channel":CHANNEL,"tag":next.tag(),"version":next.number(),"source":"a".repeat(40),
            "setup_sha256":"b".repeat(64),"payload_sha256":"c".repeat(64),"setup_size_bytes":1024,"payload_size_bytes":1024*1024});
        let parse=|m:&serde_json::Value|Manifest::parse(&serde_json::to_vec(m).unwrap(),current);
        assert_eq!(parse(&m).unwrap().unwrap().version,next);
        m["tag"]=json!("relay-agent-v195");assert!(parse(&m).is_err());
        m["tag"]=json!(next.tag());m["payload_size_bytes"]=json!(PAYLOAD_MAX+1);assert!(parse(&m).is_err());
        m["payload_size_bytes"]=json!(1024);m["tag"]=json!(current.tag());m["version"]=json!(current.number());assert_eq!(parse(&m).unwrap(),None);
        assert!(Manifest::parse(&serde_json::to_vec(&m).unwrap(),next).is_err());
    }
    #[test]
    fn download_policy_rejects_cross_channel_and_arbitrary_redirects(){
        let a=Asset::Manifest;
        assert!(download_target(a,&a.url(),false).is_some());
        let repair=Asset::VersionManifest(Version::CURRENT);
        assert!(download_target(repair,&repair.url(),false).is_some());
        assert!(download_target(repair,&a.url(),false).is_none());
        assert!(download_target(a,&repair.url(),false).is_none());
        assert!(download_target(a,"https://release-assets.githubusercontent.com/asset?sig=synthetic",true).is_some());
        for bad in ["http://github.com/x","https://github.com/tamnv2/supra-inventory/releases/download/inventory-channel/agent-latest.json",
            "https://github.com.evil.invalid/x","https://github.com@evil.invalid/x","https://release-assets.githubusercontent.com.evil.invalid/x",
            "https://objects.githubusercontent.com:443/x","https://objects.githubusercontent.com/x#fragment"]{
            assert!(download_target(a,bad,true).is_none());
        }
        assert!(download_target(a,"https://objects.githubusercontent.com/x",false).is_none());
    }
    #[test]
    fn bounded_optional_notes_do_not_change_channel_or_identity(){
        use serde_json::json;
        let v=json!({"release_notes":["  First\r\nSecond\tline  ","",42,"\u{202e}Safe","x".repeat(181),"4","5","6"]});
        let n=release_notes(&v);
        assert_eq!(n.len(),5);assert_eq!(n[0],"First  Second line");assert_eq!(n[1],"Safe");
        assert_eq!(n[2].chars().count(),180);assert_eq!(n[4],"5");
        assert!(release_notes(&json!({})).is_empty());
    }
    #[test]
    fn numeric_version_order(){
        assert!(Version::parse_tag("relay-agent-rust-v2.0.10").unwrap()>
            Version::parse_tag("relay-agent-rust-v2.0.9").unwrap());
    }
}
