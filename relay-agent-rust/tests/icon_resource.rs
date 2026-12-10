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

 
#[test]
fn native_version_resource_is_deterministic_and_exact(){
    let png=include_bytes!("../../relay-agent/app-icon.png");
    let mut a=build_icon::resource(png).unwrap();let start=a.len();
    let mut b=a.clone();
    build_icon::append_version(&mut a,"2.0.0").unwrap();
    build_icon::append_version(&mut b,"2.0.0").unwrap();
    assert_eq!(a,b);
    let word=|i:usize|u16::from_le_bytes(a[i..i+2].try_into().unwrap());
    let dword=|i:usize|u32::from_le_bytes(a[i..i+4].try_into().unwrap());
    assert_eq!(word(start+10),16);assert_eq!(word(start+14),1);
    assert_eq!(word(start+22),0x0409);
    let data=start+32;
    assert_eq!(word(data+2),52);assert_eq!(word(data+4),0);
    assert_eq!(dword(start),u32::from(word(data)));
    let fixed=data+40;
    assert_eq!(dword(fixed),0xfeef04bd);assert_eq!(dword(fixed+8),0x00020000);
    assert_eq!(dword(fixed+12),0);assert_eq!(dword(fixed+16),0x00020000);
    let unchanged=a.clone();
    assert!(build_icon::append_version(&mut a,"195").is_err());
    assert!(build_icon::append_version(&mut a,"2.0.0-beta").is_err());
    assert_eq!(a,unchanged);
}

#[cfg(windows)]
#[test]
fn built_native_exe_exposes_exact_file_and_product_version(){
    use std::ffi::c_void;
    #[link(name="version")]
    extern "system"{
        fn GetFileVersionInfoSizeW(path:*const u16,handle:*mut u32)->u32;
        fn GetFileVersionInfoW(path:*const u16,handle:u32,size:u32,data:*mut c_void)->i32;
        fn VerQueryValueW(data:*const c_void,sub:*const u16,value:*mut *mut c_void,len:*mut u32)->i32;
    }
    let path:Vec<u16>=env!("CARGO_BIN_EXE_supra-agent-rust").encode_utf16().chain(Some(0)).collect();
    let mut handle=0;
    let size=unsafe{GetFileVersionInfoSizeW(path.as_ptr(),&mut handle)};
    assert!(size>0&&size<=65536);
    let mut data=vec![0u32;((size+3)/4)as usize];
    assert_ne!(unsafe{GetFileVersionInfoW(path.as_ptr(),0,size,data.as_mut_ptr().cast())},0);
    let mut value=std::ptr::null_mut();let mut len=0;
    let root=[92u16,0];
    assert_ne!(unsafe{VerQueryValueW(data.as_ptr().cast(),root.as_ptr(),&mut value,&mut len)},0);
    assert!(!value.is_null()&&len>=52);
    let fixed=unsafe{std::slice::from_raw_parts(value.cast::<u8>(),52)};
    let dword=|i:usize|u32::from_le_bytes(fixed[i..i+4].try_into().unwrap());
    assert_eq!(dword(0),0xfeef04bd);
    // Compare both actual PE version fields with the package version, not a stale release constant.
    let parts:Vec<u32>=env!("CARGO_PKG_VERSION").split('.').map(|part|part.parse::<u32>().unwrap()).collect();
    assert_eq!(parts.len(),3);
    assert!(parts.iter().all(|&part|part<=0xffff));
    let expected=((parts[0]<<16)|parts[1],parts[2]<<16);
    assert_eq!((dword(8),dword(12)),expected);
    assert_eq!((dword(16),dword(20)),expected);
}
