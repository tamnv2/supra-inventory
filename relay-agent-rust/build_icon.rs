//! Minimal Windows .res encoding for the existing approved 64x64 RGB PNG.
//! No decoder, dependency, external tool, temporary ICO or legacy-source writes.
pub const GROUP_ID:u16=101;
const IMAGE_ID:u16=1;

fn u16le(out:&mut Vec<u8>,n:u16){out.extend_from_slice(&n.to_le_bytes());}
fn u32le(out:&mut Vec<u8>,n:u32){out.extend_from_slice(&n.to_le_bytes());}

fn record(out:&mut Vec<u8>,kind:u16,name:u16,lang:u16,flags:u16,data:&[u8]){
    u32le(out,data.len() as u32);u32le(out,32);
    u16le(out,0xffff);u16le(out,kind);
    u16le(out,0xffff);u16le(out,name);
    u32le(out,0);u16le(out,flags);u16le(out,lang);
    u32le(out,0);u32le(out,0);
    out.extend_from_slice(data);
    out.resize((out.len()+3)&!3,0);
}

pub fn resource(png:&[u8])->Result<Vec<u8>,&'static str>{
    // The pinned v195 asset is already opaque RGB 64x64, exactly the
    // GenerateIcon.ps1 output dimensions. Retain its original PNG bytes.
    if png.len()<45||png.len()>1024*1024||
        png.get(..8)!=Some(&[137,80,78,71,13,10,26,10][..])||
        png.get(8..29)!=Some(&[0,0,0,13,73,72,68,82,0,0,0,64,0,0,0,64,8,2,0,0,0][..])||
        !png.ends_with(&[0,0,0,0,73,69,78,68,174,66,96,130]){
        return Err("expected approved opaque 64x64 RGB icon PNG");
    }
    let mut out=Vec::with_capacity(png.len()+120);
    record(&mut out,0,0,0,0,&[]);
    record(&mut out,3,IMAGE_ID,0,0x1030,png);
    // GRPICONDIR + one GRPICONDIRENTRY. Windows 10/11 support a PNG
    // RT_ICON image. The image ID is local to this executable.
    let mut group=vec![0,0,1,0,1,0,64,64,0,0];
    u16le(&mut group,1);u16le(&mut group,24);
    u32le(&mut group,png.len() as u32);u16le(&mut group,IMAGE_ID);
    record(&mut out,14,GROUP_ID,0,0x1030,&group);
    Ok(out)
}

 
// RT_VERSION follows the same deterministic .res writer as the existing icon.
fn pad4(v:&mut Vec<u8>){v.resize((v.len()+3)&!3,0);}
fn utf16z(s:&str)->Vec<u8>{s.encode_utf16().chain(std::iter::once(0)).flat_map(u16::to_le_bytes).collect()}
fn version_block(key:&str,kind:u16,value_len:u16,value:&[u8],children:&[Vec<u8>])->Vec<u8>{
    let mut out=vec![0,0];u16le(&mut out,value_len);u16le(&mut out,kind);
    out.extend(utf16z(key));pad4(&mut out);out.extend_from_slice(value);
    for child in children{pad4(&mut out);out.extend_from_slice(child);}
    let len=u16::try_from(out.len()).expect("bounded version block");
    out[..2].copy_from_slice(&len.to_le_bytes());out
}
pub fn append_version(out:&mut Vec<u8>,version:&str)->Result<(),&'static str>{
    let parts:Vec<_>=version.split('.').map(str::parse::<u16>).collect::<Result<_,_>>().map_err(|_|"numeric version required")?;
    if parts.len()!=3{return Err("three-part version required");}
    let ms=(u32::from(parts[0])<<16)|u32::from(parts[1]);let ls=u32::from(parts[2])<<16;
    let mut fixed=Vec::new();
    // VS_FIXEDFILEINFO: signature, structure version, file/product versions,
    // flags, NT/Win32, application type, no fabricated build timestamp.
    for n in [0xfeef04bd,0x00010000,ms,ls,ms,ls,0x3f,0,0x00040004,1,0,0,0]{u32le(&mut fixed,n);}
    let display=format!("{}.{}.{}.0",parts[0],parts[1],parts[2]);
    let value=utf16z(&display);let units=(value.len()/2)as u16;
    let strings=version_block("040904B0",1,0,&[],&[
        version_block("FileVersion",1,units,&value,&[]),
        version_block("ProductVersion",1,units,&value,&[]),
    ]);
    let info=version_block("StringFileInfo",1,0,&[],&[strings]);
    let var=version_block("VarFileInfo",1,0,&[],&[version_block("Translation",0,4,&[9,4,0xb0,4],&[])]);
    let root=version_block("VS_VERSION_INFO",0,52,&fixed,&[info,var]);
    record(out,16,1,0x0409,0x0030,&root);
    Ok(())
}
