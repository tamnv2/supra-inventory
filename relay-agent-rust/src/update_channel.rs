//! v2.x channel selection only. Not a downloader/installer or a signature check.
//! Never accept the v195 integer-tag channel; no shared Worker route changed.
//! Proposed GitHub tag namespace is deliberately disjoint from legacy regex.
pub const TAG_PREFIX:&str="relay-agent-rust-v";
pub const CHANNEL:&str="agent-rust-v2";
#[derive(Clone,Copy,Debug,PartialEq,Eq,PartialOrd,Ord)]
pub struct Version{pub major:u32,pub minor:u32,pub patch:u32}
impl Version{
    pub const CURRENT:Self=Self{major:2,minor:0,patch:0};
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
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn no_cross_channel_or_downgrade(){
        let current=Version::CURRENT;
        let newer=Version{patch:1,..current};
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.1",newer,current),Some(newer));
        assert_eq!(candidate("legacy","relay-agent-rust-v2.0.1",newer,current),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-v195",newer,current),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-v200",newer,current),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.0",current,newer),None);
        assert_eq!(candidate(CHANNEL,"relay-agent-rust-v2.0.1",current,current),None);
        for invalid in ["relay-agent-rust-v3.0.0","relay-agent-rust-v2.00.1",
            "relay-agent-rust-v2.0.1-beta","relay-agent-rust-v2.0.1.1","relay-agent-rust-v2.+1.0"]{
            assert_eq!(Version::parse_tag(invalid),None);
        }
    }
    #[test]
    fn numeric_version_order(){
        assert!(Version::parse_tag("relay-agent-rust-v2.0.10").unwrap()>
            Version::parse_tag("relay-agent-rust-v2.0.9").unwrap());
    }
}
