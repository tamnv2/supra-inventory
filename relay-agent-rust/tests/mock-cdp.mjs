// Synthetic local-only CDP protocol fixture; no browser or provider.
import http from 'node:http';
import {createHash} from 'node:crypto';
const server=http.createServer((req,res)=>{
  if(req.url!=='/json/list'){res.writeHead(404).end();return;}
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify([{type:'page',url:'https://wms-supra.winmart.vn/sft3/app/saleorder/auto-pickpack-confirm',webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+'/devtools/page/test'}]));
});
server.on('upgrade',(req,socket,head)=>{
  if(req.url!=='/devtools/page/test'||!req.headers['sec-websocket-key']){socket.destroy();return;}
  const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  let data=Buffer.alloc(0);
  function receive(chunk){
    data=Buffer.concat([data,chunk]);
    while(data.length>=2){
      const opcode=data[0]&15,masked=(data[1]&128)!==0;
      let len=data[1]&127,offset=2;
      if(len===126){if(data.length<4)return;len=data.readUInt16BE(2);offset=4;}
      if(len===127||!masked||len>65536){socket.destroy();return;}
      if(data.length<offset+4+len)return;
      const mask=data.subarray(offset,offset+4);
      const body=Buffer.from(data.subarray(offset+4,offset+4+len));data=data.subarray(offset+4+len);
      for(let i=0;i<body.length;i++)body[i]^=mask[i%4];
      if(opcode===8){socket.end();return;}
      if(opcode!==1){socket.destroy();return;}
      let cmd;try{cmd=JSON.parse(body.toString('utf8'));}catch{socket.destroy();return;}
      if(cmd.params?.expression==='no-response')continue;
      const response=Buffer.from(JSON.stringify({id:cmd.id,result:cmd.method==='Runtime.evaluate'?{result:{value:'{"ready":true}'}}:{}}));
      const header=response.length<126?Buffer.from([0x81,response.length]):Buffer.from([0x81,126,response.length>>8,response.length&255]);
      socket.write(Buffer.concat([header,response]));
    }
  }
  socket.on('data',receive);if(head.length)receive(head);
});
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
