//! Read-only XLSX parser port of v195 D167SkuWorkbook.cs.
//! No stock quantities, bin identities, WMS authentication or network calls
//! are retained in the returned snapshot.
use regex::Regex;
use roxmltree::{Document, Node, ParsingOptions};
use sha2::{Digest,Sha256};
use std::{collections::{HashMap,HashSet},io::{Cursor,Read},sync::OnceLock};
use unicode_general_category::{get_general_category,GeneralCategory};
use unicode_normalization::UnicodeNormalization;
use zip::{ZipArchive,result::ZipError};

const MAX_ROWS:usize=50_000;
const MAX_SOURCE:usize=15_000_000;
const MAX_XML:u64=60_000_000;
const NS:&str="http://schemas.openxmlformats.org/spreadsheetml/2006/main";
#[derive(Clone,Debug,PartialEq,Eq)]
pub struct SkuItem {
    pub sku:String,pub product_name:String,pub base_units:Option<String>,
    pub area:&'static str,pub area_verified:bool,pub area_reason:&'static str,
}
pub struct Workbook {
    pub items:Vec<SkuItem>,pub fingerprint:String,pub source_rows:usize,pub pickable_rows:usize,
}
#[derive(Default)]
struct Group {
    name:String,units:HashSet<String>,invalid_units:bool,areas:HashSet<&'static str>,
    invalid_area:bool,pickable:usize,
}
type Result<T> = std::result::Result<T,&'static str>;

fn text_content(node:Node<'_, '_>)->String {
    node.descendants().filter(|n|n.is_text()).filter_map(|n|n.text()).collect()
}
fn rich_text(node:Node<'_, '_>)->String {
    node.descendants().filter(|n|n.has_tag_name((NS,"t"))).map(text_content).collect()
}
fn decode_xml(bytes:Vec<u8>)->Result<String>{
    if bytes.starts_with(&[0xff,0xfe]) || bytes.starts_with(&[0xfe,0xff]){
        let little=bytes[0]==0xff;
        if (bytes.len()-2)%2!=0{return Err("D167_WMS_XML_INVALID");}
        let units:Vec<u16>=bytes[2..].chunks_exact(2).map(|b|
            if little {u16::from_le_bytes([b[0],b[1]])}else{u16::from_be_bytes([b[0],b[1]])}).collect();
        String::from_utf16(&units).map_err(|_|"D167_WMS_XML_INVALID")
    }else{
        String::from_utf8(bytes).map(|s|s.trim_start_matches('\u{feff}').to_owned())
            .map_err(|_|"D167_WMS_XML_INVALID")
    }
}
fn xml_entry(zip:&mut ZipArchive<Cursor<&[u8]>>,name:&str,oversize:&'static str)->Result<Option<String>>{
    let f=match zip.by_name(name){
        Ok(f)=>f,Err(ZipError::FileNotFound)=>return Ok(None),
        Err(_)=>return Err("D167_WMS_XLSX_INVALID"),
    };
    if f.size()>MAX_XML{return Err(oversize);}
    let mut buf=Vec::new();
    f.take(MAX_XML+1).read_to_end(&mut buf).map_err(|_|"D167_WMS_XLSX_INVALID")?;
    if buf.len() as u64>MAX_XML{return Err(oversize);}
    decode_xml(buf).map(Some)
}
fn xml_doc(s:&str)->Result<Document<'_>>{
    // Reject DTD and external entities; parser defaults are fail-closed.
    Document::parse_with_options(s,ParsingOptions{allow_dtd:false,..Default::default()})
        .map_err(|_|"D167_WMS_XML_INVALID")
}
fn cells(row:Node<'_, '_>,shared:&[String])->Result<HashMap<usize,String>>{
    let mut values=HashMap::new();
    for cell in row.children().filter(|n|n.has_tag_name((NS,"c"))){
        let mut index=0usize;
        for b in cell.attribute("r").unwrap_or("").bytes(){
            if !b.is_ascii_alphabetic(){break;}
            index=index.checked_mul(26).and_then(|i|i.checked_add((b.to_ascii_uppercase()-b'A'+1) as usize))
                .ok_or("D167_WMS_CELL_ADDRESS_INVALID")?;
        }
        if index==0{continue;}
        let t=cell.attribute("t").unwrap_or("");
        let mut value=if t=="inlineStr"{rich_text(cell)}else{
            cell.children().find(|n|n.has_tag_name((NS,"v"))).map(text_content).unwrap_or_default()
        };
        if t=="s"{
            let n=value.trim().parse::<usize>().map_err(|_|"D167_WMS_SHARED_STRING_OOB")?;
            value=shared.get(n).ok_or("D167_WMS_SHARED_STRING_OOB")?.clone();
        }
        values.insert(index-1,value);
    }
    Ok(values)
}
fn collapse(s:&str)->String{s.split_whitespace().collect::<Vec<_>>().join(" ")}
fn header(s:&str)->String{
    let low=s.trim().to_lowercase();
    let decomposed:String=low.nfd().filter(|&c|get_general_category(c)!=GeneralCategory::NonspacingMark)
        .map(|c|if c=='đ'{'d'}else{c}).collect();
    collapse(&decomposed.nfc().collect::<String>())
}
fn classify(location:&str)->&'static str {
    static PATTERN:OnceLock<Regex>=OnceLock::new();
    let value=location.trim().to_uppercase();
    if value=="LTA" || value.starts_with("LTA."){"LTA"}
    else if PATTERN.get_or_init(||Regex::new(r"^\d{1,3}\.\d{1,3}\.\d{1,3}$").unwrap()).is_match(&value){"SHELVING"}
    else{"UNKNOWN"}
}
fn unit_valid(unit:&str)->bool{
    (1..=32).contains(&unit.len()) && unit.bytes().all(|c|c.is_ascii_uppercase()||c.is_ascii_digit())
}
fn scientific(sku:&str)->bool{
    static PATTERN:OnceLock<Regex>=OnceLock::new();
    PATTERN.get_or_init(||Regex::new(r"^[\d.]+[eE][+-]?\d+$").unwrap()).is_match(sku)
}
pub fn parse(bytes:&[u8])->Result<Workbook>{
    if bytes.len()<8 || bytes.len()>MAX_SOURCE || !bytes.starts_with(b"PK"){
        return Err("D167_WMS_SOURCE_NOT_XLSX");
    }
    let mut zip=ZipArchive::new(Cursor::new(bytes)).map_err(|_|"D167_WMS_XLSX_INVALID")?;
    let shared=match xml_entry(&mut zip,"xl/sharedStrings.xml","D167_WMS_SHARED_XML_OVERSIZE")?{
        Some(xml)=>xml_doc(&xml)?.descendants().filter(|n|n.has_tag_name((NS,"si"))).map(rich_text).collect(),
        None=>Vec::new(),
    };
    let xml=xml_entry(&mut zip,"xl/worksheets/sheet1.xml","D167_WMS_SHEET_UNSUPPORTED")?
        .ok_or("D167_WMS_SHEET_UNSUPPORTED")?;
    let doc=xml_doc(&xml)?;
    let mut rows=doc.descendants().filter(|n|n.has_tag_name((NS,"row")));
    let first=rows.next().ok_or("D167_WMS_ROW_COUNT_INVALID")?;
    let mut headers=HashMap::new();
    for (i,value) in cells(first,&shared)?{
        if headers.insert(header(&value),i).is_some(){return Err("D167_WMS_DUPLICATE_HEADER");}
    }
    for (key,error) in [
        ("sku","D167_WMS_HEADER_MISSING_sku"),("ten san pham","D167_WMS_HEADER_MISSING_ten san pham"),
        ("dc site","D167_WMS_HEADER_MISSING_dc site"),("ma vtlt","D167_WMS_HEADER_MISSING_ma vtlt"),
        ("tinh chat lt","D167_WMS_HEADER_MISSING_tinh chat lt")
    ]{
        if !headers.contains_key(key){return Err(error);}
    }
    let mut groups:HashMap<String,Group>=HashMap::new();
    let (mut source_rows,mut pickable_rows,mut row_count)=(0,0,0);
    for row in rows{
        row_count+=1;
        if row_count>MAX_ROWS{return Err("D167_WMS_ROW_COUNT_INVALID");}
        let values=cells(row,&shared)?;
        let field=|key:&str|headers.get(key).and_then(|i|values.get(i)).map(|s|s.trim()).unwrap_or("");
        let sku=field("sku");
        let name:String=collapse(field("ten san pham")).nfc().collect();
        if sku.is_empty() && name.is_empty(){continue;}
        source_rows+=1;
        if sku.is_empty() || sku.encode_utf16().count()>128 || name.is_empty() ||
            name.encode_utf16().count()>500 || scientific(sku){return Err("D167_WMS_BAD_SKU_NAME");}
        if !field("dc site").eq_ignore_ascii_case("1291 - Urban"){return Err("D167_WMS_WRONG_SITE");}
        let g=groups.entry(sku.to_owned()).or_insert_with(||Group{name:name.clone(),..Default::default()});
        if g.name!=name{return Err("D167_WMS_SKU_NAME_CONFLICT");}
        let unit=field("base units");
        if !unit.is_empty(){
            if unit_valid(unit){g.units.insert(unit.to_owned());}else{g.invalid_units=true;}
        }
        if field("tinh chat lt").to_uppercase()=="CÓ THỂ LẤY HÀNG"{
            pickable_rows+=1;g.pickable+=1;
            let area=classify(field("ma vtlt"));
            if area=="UNKNOWN"{g.invalid_area=true;}else{g.areas.insert(area);}
        }
    }
    if row_count==0{return Err("D167_WMS_ROW_COUNT_INVALID");}
    if source_rows==0 || groups.is_empty() || groups.len()>5000{return Err("D167_WMS_INVALID_CATALOG_SIZE");}
    let mut items:Vec<_>=groups.into_iter().map(|(sku,g)|{
        let valid=!g.invalid_area && g.areas.len()<=1;
        let area=if valid && g.areas.len()==1{*g.areas.iter().next().unwrap()}else{"UNKNOWN"};
        let reason=if g.invalid_area{"INVALID_PICKABLE_LOCATION"}else if g.areas.len()>1{"MULTIPLE_AREA"}
            else if g.pickable==0{"NO_PICKABLE_LOCATION"}else{"VERIFIED"};
        let units=if !g.invalid_units && g.units.len()==1{g.units.into_iter().next()}else{None};
        SkuItem{sku,product_name:g.name,base_units:units,area,area_verified:valid,area_reason:reason}
    }).collect();
    // .NET StringComparer.Ordinal compares UTF-16 code units, not UTF-8 bytes.
    items.sort_by(|a,b|a.sku.encode_utf16().cmp(b.sku.encode_utf16()));
    let with_units=items.iter().any(|i|i.base_units.is_some());
    let mut hash=Sha256::new();
    for (index,i) in items.iter().enumerate(){
        if index>0{hash.update(b"\n");}
        hash.update(i.sku.as_bytes());hash.update(b"\t");
        hash.update(i.product_name.as_bytes());hash.update(b"\t");
        hash.update(i.area.as_bytes());hash.update(b"\t");
        hash.update(if i.area_verified{b"1"}else{b"0"});hash.update(b"\t");
        hash.update(i.area_reason.as_bytes());
        if with_units{hash.update(b"\t");hash.update(i.base_units.as_deref().unwrap_or("").as_bytes());}
    }
    let fingerprint=format!("{:x}",hash.finalize());
    Ok(Workbook{items,fingerprint,source_rows,pickable_rows})
}

#[cfg(test)]
mod tests{
    use super::*;
    use std::io::Write;
    use zip::{ZipWriter,write::SimpleFileOptions,CompressionMethod};
    fn fixture(rows:&[Vec<&str>],header_units:bool)->Vec<u8>{
        let mut xml=format!("<worksheet xmlns=\"{NS}\"><sheetData>");
        let mut headers=vec!["SKU","Tên sản phẩm","DC Site","Mã VTLT","Tính chất LT"];
        if header_units{headers.push("Base Units");}
        for (i,row) in std::iter::once(&headers).chain(rows.iter()).enumerate(){
            xml.push_str("<row>");
            for (j,value) in row.iter().enumerate(){
                xml.push_str(&format!("<c r=\"{}{}\" t=\"inlineStr\"><is><t>{}</t></is></c>",(b'A'+j as u8) as char,i+1,value));
            }
            xml.push_str("</row>");
        }
        xml.push_str("</sheetData></worksheet>");
        zip_fixture(&xml,None)
    }
    fn zip_fixture(xml:&str,shared:Option<&str>)->Vec<u8>{
        let mut z=ZipWriter::new(Cursor::new(Vec::new()));
        let opt=SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        z.start_file("xl/worksheets/sheet1.xml",opt).unwrap();z.write_all(xml.as_bytes()).unwrap();
        if let Some(s)=shared{z.start_file("xl/sharedStrings.xml",opt).unwrap();z.write_all(s.as_bytes()).unwrap();}
        z.finish().unwrap().into_inner()
    }
    fn row<'a>(unit:&'a str,loc:&'a str)->Vec<&'a str>{
        vec!["00000001","Synthetic","1291 - Urban",loc,"Có thể lấy hàng",unit]
    }
    #[test]
    fn v195_base_units_and_exact_hash(){
        let legacy=parse(&fixture(&[row("","1.2.3")],false)).unwrap();
        let empty=parse(&fixture(&[row("","1.2.3")],true)).unwrap();
        let a=parse(&fixture(&[row(" G1 ","1.2.3"),row("G1","1.2.3"),row("","1.2.3")],true)).unwrap();
        let b=parse(&fixture(&[row("G2","1.2.3")],true)).unwrap();
        assert_eq!(legacy.fingerprint,"31e67966e24f83dccdca7918ea17bc1dd31ad6ec67dfb938432db6536bf679a6");
        assert_eq!(empty.fingerprint,legacy.fingerprint);
        assert_eq!(a.fingerprint,"16cf1dc09d650bae8d0f64c3c3c5be25d3b7d59d913e13eee6d90bd6faf1423d");
        assert_ne!(a.fingerprint,b.fingerprint);
        assert_eq!(a.items[0].sku,"00000001");
        assert_eq!(a.items[0].base_units.as_deref(),Some("G1"));
        assert_eq!(a.source_rows,3);assert_eq!(a.pickable_rows,3);
        for invalid in ["G2","not a code","g1"]{
            let w=parse(&fixture(&[row("G1","1.2.3"),row(invalid,"1.2.3")],true)).unwrap();
            assert!(w.items[0].base_units.is_none());
        }
    }
    #[test]
    fn area_precedence_and_no_pickable(){
        let a=parse(&fixture(&[row("G1","LTA.1"),row("G1","1.2.3")],true)).unwrap();
        assert_eq!(a.items[0].area_reason,"MULTIPLE_AREA");assert!(!a.items[0].area_verified);
        let a=parse(&fixture(&[row("G1","LTA.1"),row("G1","wrong")],true)).unwrap();
        assert_eq!(a.items[0].area_reason,"INVALID_PICKABLE_LOCATION");
        let mut r=row("G1","wrong");r[4]="Not pickable";
        let a=parse(&fixture(&[r],true)).unwrap();
        assert_eq!(a.items[0].area_reason,"NO_PICKABLE_LOCATION");assert!(a.items[0].area_verified);
        assert_eq!(a.pickable_rows,0);
    }
    #[test]
    fn fail_closed_site_name_and_scientific_sku(){
        let mut r=row("G1","LTA");r[2]="other";
        assert_eq!(parse(&fixture(&[r],true)).err(),Some("D167_WMS_WRONG_SITE"));
        let mut r=row("G1","LTA");r[0]="1.23E+5";
        assert_eq!(parse(&fixture(&[r],true)).err(),Some("D167_WMS_BAD_SKU_NAME"));
        let mut r=row("G1","LTA");r[1]="Different";
        assert_eq!(parse(&fixture(&[row("G1","LTA"),r],true)).err(),Some("D167_WMS_SKU_NAME_CONFLICT"));
        assert_eq!(parse(b"not zip").err(),Some("D167_WMS_SOURCE_NOT_XLSX"));
    }
    #[test]
    fn shared_string_rich_text_and_bounds(){
        let xml=format!("<worksheet xmlns=\"{NS}\"><sheetData><row><c r=\"A1\" t=\"s\"><v>0</v></c></row><row/></sheetData></worksheet>");
        let s=format!("<sst xmlns=\"{NS}\"><si><r><t>S</t></r><r><t>KU</t></r></si></sst>");
        assert_eq!(parse(&zip_fixture(&xml,Some(&s))).err(),Some("D167_WMS_HEADER_MISSING_ten san pham"));
        let broken=xml.replace("<v>0</v>","<v>1</v>");
        assert_eq!(parse(&zip_fixture(&broken,Some(&s))).err(),Some("D167_WMS_SHARED_STRING_OOB"));
        assert_eq!(parse(&zip_fixture("<!DOCTYPE x [<!ENTITY y 'a'>]><x>&y;</x>",None)).err(),Some("D167_WMS_XML_INVALID"));
    }
}
