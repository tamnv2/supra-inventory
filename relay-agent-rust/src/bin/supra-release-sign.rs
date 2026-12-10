//! Protected release runner utility; not included in the distributed package.
use ring::signature::{Ed25519KeyPair,KeyPair};
use std::io::Read;
use supra_agent_core::release_signing::{signing_bytes,verify,MANIFEST_DOMAIN,PAYLOAD_DOMAIN,MAX_STATEMENT};
fn hex(bytes:&[u8])->String{bytes.iter().map(|b|format!("{b:02x}")).collect()}
fn run()->Result<(),()>{
    let args:Vec<String>=std::env::args().skip(1).collect();
    if args.len()==3&&args[0]=="verify-dist"{
        return supra_agent_core::release_signing::verify_distribution(std::path::Path::new(&args[1]),
            supra_agent_core::release_signing::RELEASE_PUBLIC_KEY,supra_agent_core::update_channel::Version::CURRENT,&args[2]).map_err(|_|());
    }
    if args.len()==4&&args[0]=="verify-dist-version"{
        let version=supra_agent_core::update_channel::Version::parse_tag(&args[3]).ok_or(())?;
        return supra_agent_core::release_signing::verify_distribution(std::path::Path::new(&args[1]),
            supra_agent_core::release_signing::RELEASE_PUBLIC_KEY,version,&args[2]).map_err(|_|());
    }
    let check_only=args.len()==2&&args[0]=="check-key";
    if !check_only&&args.len()!=3{return Err(());}
    let domain=if check_only{None}else{Some(match args[0].as_str(){"manifest"=>MANIFEST_DOMAIN,"payload"=>PAYLOAD_DOMAIN,_=>return Err(())})};
    let mut secret=String::new();std::io::stdin().take(4096).read_to_string(&mut secret).map_err(|_|())?;
    let key=secret.trim();if key.len()<64||key.len()>2048||key.len()%2!=0||!key.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){return Err(());}
    let mut der=Vec::with_capacity(key.len()/2);
    for i in (0..key.len()).step_by(2){der.push(u8::from_str_radix(&key[i..i+2],16).map_err(|_|())?);}
    let pair=Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der).map_err(|_|())?;
    let expected=if check_only{&args[1]}else{&args[2]};
    if hex(pair.public_key().as_ref())!=expected.as_str(){return Err(());}
    if check_only{return Ok(());}
    let domain=domain.ok_or(())?;
    let mut s=Vec::new();std::fs::File::open(&args[1]).map_err(|_|())?.take((MAX_STATEMENT+1)as u64).read_to_end(&mut s).map_err(|_|())?;
    let msg=signing_bytes(domain,&s).ok_or(())?;
    let signature=hex(pair.sign(&msg).as_ref());
    verify(&args[2],domain,&s,&signature).map_err(|_|())?;
    println!("{signature}");Ok(())
}
fn main(){if run().is_err(){eprintln!("RUST_RELEASE_SIGNING_FAILED");std::process::exit(2);}}
