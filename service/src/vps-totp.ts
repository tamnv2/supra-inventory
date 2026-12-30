// RFC 6238, dedicated optional Beta Worker secret; never logged or returned.
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function decodeVpsTotpSecret(value: string | undefined): Uint8Array | null {
  const normalized = String(value || "").trim().toUpperCase();
  if (!/^[A-Z2-7]{32}$/.test(normalized)) return null;
  const bytes = new Uint8Array(20);
  let acc = 0, bits = 0, offset = 0;
  for (const ch of normalized) {
    acc = (acc << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes[offset++] = (acc >>> bits) & 255; }
  }
  return bytes;
}
export async function vpsTotpAt(secret: Uint8Array, step: number): Promise<string> {
  if (secret.length !== 20 || !Number.isSafeInteger(step) || step < 0) throw new Error("VPS_TOTP_INVALID");
  const counter = new ArrayBuffer(8);
  const view = new DataView(counter);
  view.setUint32(0, Math.floor(step / 4294967296), false);
  view.setUint32(4, step >>> 0, false);
  const key = await crypto.subtle.importKey("raw", new Uint8Array(secret), {name:"HMAC", hash:"SHA-1"}, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter));
  const offset = digest[digest.length - 1] & 15;
  const value = ((digest[offset] & 127) << 24) | (digest[offset+1] << 16) | (digest[offset+2] << 8) | digest[offset+3];
  return String(value % 1000000).padStart(6, "0");
}
function equalCode(a: string, b: string): boolean {
  let mismatch = a.length ^ b.length;
  for (let i=0; i<6; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
export async function matchVpsTotp(secret: Uint8Array, proof: string, nowMs = Date.now()): Promise<number | null> {
  if (!/^\d{6}$/.test(proof)) return null;
  const current = Math.floor(nowMs / 30000);
  let matched: number | null = null;
  for (const step of [current,current-1,current+1]) {
    if (step < 0) continue;
    if (equalCode(await vpsTotpAt(secret, step), proof) && matched === null) matched = step;
  }
  return matched;
}
export interface VpsTotpState { last_step: number; failures: number; blocked_until_ms: number }
export function consumeVpsTotp(previous: VpsTotpState | null, step: number | null, nowMs: number) {
  const state: VpsTotpState = previous ? {...previous} : {last_step:-1, failures:0, blocked_until_ms:0};
  if (state.blocked_until_ms > nowMs) return {state, valid:false, retry_after_seconds:Math.ceil((state.blocked_until_ms-nowMs)/1000)};
  const current = Math.floor(nowMs / 30000);
  if (step !== null && Number.isSafeInteger(step) && Math.abs(current-step)<=1 && step>state.last_step) {
    state.last_step=step; state.failures=0; state.blocked_until_ms=0;
    return {state,valid:true,retry_after_seconds:0};
  }
  state.failures++;
  if (state.failures>=5) {state.failures=0; state.blocked_until_ms=nowMs+300000;}
  return {state,valid:false,retry_after_seconds:state.blocked_until_ms>nowMs ? 300 : 0};
}
export function retryVpsOtpMail(error: unknown): boolean {
  const value = error instanceof Error ? error.message : "";
  // Do not retry provider quotas, missing bindings, rejected recipients or auth failures.
  return error instanceof TypeError || /^GOOGLE_MAIL_SEND_FAILED_HTTP_5\d\d(?:_|$)/.test(value) ||
    /^PROJECT_MAIL_SEND_FAILED_(?:PROVIDER_ERROR|INTERNAL_ERROR|TEMPORARY_FAILURE|SERVICE_UNAVAILABLE|TIMEOUT)$/.test(value);
}
