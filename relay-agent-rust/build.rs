mod build_icon;
fn main(){
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=build_icon.rs");
    println!("cargo:rerun-if-changed=../relay-agent/app-icon.png");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref()!=Ok("windows"){return;}
    // Existing product and native CI are Windows x64 MSVC only.
    assert_eq!(std::env::var("TARGET").as_deref(),Ok("x86_64-pc-windows-msvc"),"Agent Windows target must be x64 MSVC");
    let root=std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("manifest dir"));
    let png=std::fs::read(root.join("../relay-agent/app-icon.png")).expect("approved v195 icon");
    let mut resource=build_icon::resource(&png).expect("approved icon resource");
    build_icon::append_version(&mut resource,env!("CARGO_PKG_VERSION")).expect("native file version resource");
    let output=std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("out dir")).join("supra-agent-icon.res");
    std::fs::write(&output,resource).expect("write icon resource");
    println!("cargo:rustc-link-arg-bin=supra-agent-rust={}",output.display());
    // Native equivalent of the v195 Deterministic build property; the CI
    // gate independently cleans and rebuilds the exact same release EXE.
    println!("cargo:rustc-link-arg-bin=supra-agent-rust=/Brepro");
}
