// E541 field repair: invalidation only; no personnel data or Firebase permission.
const TAG = "e541-lite-roster";
type Attachment = { lite_roster_uid: string; lite_roster_expires_at_ms: number };
const frame = '{"type":"roster_changed"}';
export function openLiteRosterSocket(state: DurableObjectState, request: Request, uid: string, expiresAtMs: number): Response {
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket")
    return new Response(null,{status:426});
  if (!uid || !Number.isSafeInteger(expiresAtMs) || expiresAtMs<=Date.now() || expiresAtMs>Date.now()+3600000)
    return new Response(null,{status:401});
  for(const socket of state.getWebSockets(TAG)){
    try{const a=socket.deserializeAttachment() as Attachment;
      if(a?.lite_roster_uid===uid)socket.close(1000,"replaced");
    }catch{/* closing */}
  }
  const [client,server]=Object.values(new WebSocketPair());
  server.serializeAttachment({lite_roster_uid:uid,lite_roster_expires_at_ms:expiresAtMs});
  state.acceptWebSocket(server,[TAG]);
  try{server.send(frame);}catch{/* disconnected */}
  return new Response(null,{status:101,webSocket:client});
}
export function notifyLiteRosterSockets(state: DurableObjectState,now=Date.now()):void{
  for(const socket of state.getWebSockets(TAG)){
    try{const a=socket.deserializeAttachment() as Attachment;
      if(!a?.lite_roster_uid||!Number.isSafeInteger(a.lite_roster_expires_at_ms)||a.lite_roster_expires_at_ms<=now){
        socket.close(4401,"expired");continue;
      }
      // No data; the HTTP snapshot independently revalidates live authority.
      socket.send(frame);
    }catch{/* do not interrupt projection acknowledgement */}
  }
}
