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
