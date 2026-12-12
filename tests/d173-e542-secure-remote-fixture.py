"""CI-only synthetic WebRTC fixture; no production browser, input or provider access."""
import os
import sys
from playwright.sync_api import sync_playwright

JS = r"""async (unitOnly) => {
  const assert = (ok, label) => { if (!ok) throw Error(label); };
  const delay = ms => new Promise(r => setTimeout(r, ms));
  async function until(test, label) {
    for (let i = 0; i < 200; i++) { if (test()) return; await delay(25); }
    throw Error(label);
  }
  // Fabricated states only. Never inspect a real page or credential.
  const state = {consent:false, authenticated:false, route:'/login', password:false};
  const allowed = s => s.consent === true && s.authenticated === true &&
    s.route === '/fixture' && s.password === false;
  for (const route of ['/login','/auth','/sso','/signin','/unknown']) {
    assert(!allowed({...state, consent:true,authenticated:true,route}), 'route deny');
  }
  assert(!allowed({consent:true,authenticated:true,route:'/fixture',password:true}), 'password deny');
  assert(!allowed({consent:false,authenticated:true,route:'/fixture',password:false}), 'consent deny');
  assert(!allowed({consent:true,authenticated:false,route:'/fixture',password:false}), 'auth deny');
  assert(!allowed({consent:true,authenticated:true,route:'/fixture'}), 'unknown focus deny');
  assert(allowed({consent:true,authenticated:true,route:'/fixture',password:false}), 'positive fixture');
  if (unitOnly) return 'PASS: 9 synthetic policy denials and 1 positive';
  const canvas = document.createElement('canvas'); canvas.width=64; canvas.height=64;
  const ctx=canvas.getContext('2d');
  const stream=canvas.captureStream(0), track=stream.getVideoTracks()[0];
  const video=document.createElement('video'); video.muted=true; video.autoplay=true;
  document.body.append(video);
  const sample=document.createElement('canvas'); sample.width=64; sample.height=64;
  const probe=sample.getContext('2d', {willReadFrequently:true});
  // Two peers in the same disposable browser. No signaling service or ICE server.
  const a=new RTCPeerConnection({iceServers:[]}), b=new RTCPeerConnection({iceServers:[]});
  let rx, count=0, received=0;
  const tx=a.createDataChannel('synthetic-counter');
  b.ondatachannel=e=>{rx=e.channel; rx.onmessage=m=>{
    received++; if (allowed(state) && m.data==='fixture-increment') count++;
  };};
  b.ontrack=e=>{video.srcObject=new MediaStream([e.track]);};
  const pendingA=[],pendingB=[];
  a.onicecandidate=e=>{if(e.candidate)pendingA.push(e.candidate);};
  b.onicecandidate=e=>{if(e.candidate)pendingB.push(e.candidate);};
  const paint=()=>{ctx.fillStyle=allowed(state)?'#00ff00':'#000000';ctx.fillRect(0,0,64,64);track.requestFrame();};
  const expectFrame=async green=>{
    await until(()=>{paint(); if(video.readyState<2)return false;
      probe.drawImage(video,0,0); const [r,g,b]=probe.getImageData(32,32,1,1).data;
      return green?g>150&&r<50&&b<50:r<30&&g<30&&b<30;},'decoded frame mismatch');
  };
  try {
    a.addTrack(track,stream); await a.setLocalDescription(await a.createOffer());
    await until(()=>a.iceGatheringState==='complete','offer ICE timeout');
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await until(()=>b.iceGatheringState==='complete','answer ICE timeout');
    await a.setRemoteDescription(b.localDescription);
    assert(pendingA.length>0&&pendingB.length>0,'ICE candidates absent');
    await until(()=>tx.readyState==='open'&&rx?.readyState==='open','data channel timeout');
    assert(a.localDescription.sdp.includes('a=fingerprint:')&&b.localDescription.sdp.includes('a=fingerprint:'),'DTLS fingerprint absent');
    await expectFrame(false);
    Object.assign(state,{consent:true,authenticated:true,route:'/fixture'});
    await expectFrame(true);
    tx.send('fixture-increment'); await until(()=>count===1,'fixture command not delivered');
    for(const blocked of [{route:'/login'},{route:'/auth'},{route:'/sso'},{route:'/signin'},{route:'/fixture',password:true}]){
      Object.assign(state,{route:'/fixture',password:false},blocked);
      await expectFrame(false);
      const before=received; tx.send('fixture-increment');
      await until(()=>received===before+1,'negative command not delivered');
      assert(count===1,'blocked fixture command accepted');
    }
    return 'PASS: synthetic route/focus/consent/auth checks, decoded WebRTC frames, DataChannel counter denial';
  } finally {tx.close();rx?.close();track.stop();a.close();b.close();video.srcObject=null;}
}"""

if __name__ == '__main__':
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None,
                                    headless=True)
        try:
            page = browser.new_page()
            if '--unit' in sys.argv:
                page.set_content('<!doctype html><title>Synthetic E542 fixture</title>')
            else:
                page.route('http://127.0.0.1:8765/**', lambda route: route.fulfill(
                    content_type='text/html', body='<!doctype html><title>Synthetic E542 fixture</title>'))
                page.goto('http://127.0.0.1:8765/')
            print(page.evaluate(JS, '--unit' in sys.argv))
        finally:
            browser.close()
