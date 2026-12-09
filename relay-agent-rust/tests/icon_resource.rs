#[path="../build_icon.rs"]
mod build_icon;

#[test]
fn approved_icon_resource_has_exact_payload_and_group_reference(){
    let png=include_bytes!("../../relay-agent/app-icon.png");
    let res=build_icon::resource(png).unwrap();
    let word=|at:usize|u16::from_le_bytes(res[at..at+2].try_into().unwrap());
    let dword=|at:usize|u32::from_le_bytes(res[at..at+4].try_into().unwrap());
    assert_eq!(dword(0),0);assert_eq!(dword(4),32);
    assert_eq!(dword(32) as usize,png.len());assert_eq!(dword(36),32);
    assert_eq!(word(40),0xffff);assert_eq!(word(42),3);
    assert_eq!(word(44),0xffff);assert_eq!(word(46),1);
    assert_eq!(&res[64..64+png.len()],&png[..]);
    let group=(64+png.len()+3)&!3;
    assert_eq!(dword(group),20);assert_eq!(dword(group+4),32);
    assert_eq!(word(group+10),14);assert_eq!(word(group+14),build_icon::GROUP_ID);
    let data=group+32;
    assert_eq!(word(data+2),1);assert_eq!(word(data+4),1);
    assert_eq!(&res[data+6..data+8],&[64,64]);
    assert_eq!(word(data+10),1);assert_eq!(word(data+12),24);
    assert_eq!(dword(data+14) as usize,png.len());assert_eq!(word(data+18),1);
    assert_eq!(res.len(),data+20);
}

#[test]
fn invalid_icon_shape_or_truncated_asset_fails_closed(){
    let png=include_bytes!("../../relay-agent/app-icon.png");
    let mut wrong=png.to_vec();wrong[19]=32;
    assert!(build_icon::resource(&wrong).is_err());
    assert!(build_icon::resource(&png[..29]).is_err());
    let mut wrong=png.to_vec();wrong[25]=6;
    assert!(build_icon::resource(&wrong).is_err());
}
