// D173-E298: independent, read-only PICKFACE DAMAGE 1291 SKU contract.
// The verifier is a SHA-256 digest of a dedicated high-entropy bearer key.
const PREFIX = "/api/integrations/pickface1291/v1/sku-master";
const INTERNAL = "/integration/pickface1291/v1/sku-master";
interface AuthEnv { APP_ENV: string; D173_PICKFACE_SKU_KEY_SHA256?: string }
interface WorkerEnv extends AuthEnv { INVENTORY_CORE: DurableObjectNamespace }
type Row = Record<string, SqlStorageValue>;
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff" } });
}
function route(path: string, prefix: string): string | null {
  if (path !== prefix && !path.startsWith(prefix + "/")) return null;
  return path.slice(prefix.length);
}
async function authorize(request: Request, env: AuthEnv): Promise<Response | null> {
  if (env.APP_ENV !== "beta") return json({error:"NOT_FOUND"},404);
  const verifier = env.D173_PICKFACE_SKU_KEY_SHA256 || "";
  if (!/^[a-f0-9]{64}$/.test(verifier)) return json({error:"INTEGRATION_DISABLED"},503);
  const key = /^Bearer (pfd1291_[a-f0-9]{64})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!key) return json({error:"UNAUTHORIZED"},401);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key)));
  let mismatch = 0;
  for (let i=0;i<32;i++) mismatch |= bytes[i] ^ parseInt(verifier.slice(i*2,i*2+2),16);
  return mismatch === 0 ? null : json({error:"UNAUTHORIZED"},401);
}
function validate(request: Request, url: URL, action: string): Response | null {
  if (action !== "/info" && action !== "/catalog") return json({error:"NOT_FOUND"},404);
  if (request.method !== "GET") return json({error:"METHOD_NOT_ALLOWED"},405);
  const allowed = action === "/info" ? [] : ["version","after","limit"];
  const seen = new Set<string>();
  let badQuery = false;
  url.searchParams.forEach((_value,key) => {
    if (!allowed.includes(key) || seen.has(key)) badQuery = true;
    seen.add(key);
  });
  if (badQuery) return json({error:"INVALID_QUERY"},400);
  if (action === "/catalog") {
    const version = url.searchParams.get("version") || "";
    const after = url.searchParams.get("after") || "";
    const limit = url.searchParams.get("limit") || "1000";
    if (!/^r\d+:\d+$/.test(version) || version.length > 64 || after.length > 128 ||
        /[\x00-\x1f\x7f]/.test(after) || !/^\d{1,4}$/.test(limit) ||
        Number(limit)<1 || Number(limit)>1000) return json({error:"INVALID_QUERY"},400);
  }
  return null;
}
export async function handlePickfaceSkuApi(request: Request, env: WorkerEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const action = route(url.pathname,PREFIX);
  if (action === null) return null;
  try {
    const invalid = validate(request,url,action);
    if (invalid) return invalid;
    const denied = await authorize(request,env);
    if (denied) return denied;
    const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName("inventory-core"));
    // Construct a fixed internal path. No client-provided internal identity or routing headers.
    return await core.fetch("https://inventory-core.internal"+INTERNAL+action+url.search,
      { headers: { authorization: request.headers.get("authorization")! } });
  } catch { return json({error:"INTEGRATION_UNAVAILABLE"},503); }
}
function first(state: DurableObjectState, sql: string, ...args: SqlStorageValue[]): Row {
  return state.storage.sql.exec<Row>(sql,...args).toArray()[0] || {};
}
export async function handlePickfaceSkuCore(request: Request, state: DurableObjectState, env: AuthEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const action = route(url.pathname,INTERNAL);
  if (action === null) return null;
  try {
    const invalid = validate(request,url,action);
    if (invalid) return invalid;
    const denied = await authorize(request,env);
    if (denied) return denied;
    // All SQLite reads below are synchronous, with no await between metadata and rows.
    const meta = first(state,"SELECT revision,last_full_day,membership_changed_at FROM d167_sku_meta WHERE id=1");
    const fullDay = String(meta.last_full_day || "");
    const day = new Date(Date.now()+2*3600_000).toISOString().slice(0,10);
    const coverage = first(state,`SELECT COUNT(*) AS n,COUNT(u.base_units) AS unit_count,MAX(u.updated_at) AS unit_updated_at
      FROM d167_sku_active a JOIN sku_master s ON s.sku=a.sku
      LEFT JOIN d173_sku_base_units u ON u.sku=s.sku WHERE a.active=1`);
    const count = Number(coverage.n || 0);
    const unitCount = Number(coverage.unit_count || 0);
    const version = "r"+Number(meta.revision || 0)+":"+count;
    if (action === "/catalog") {
      if (!fullDay || count===0) return json({error:"CATALOG_NOT_READY"},409);
      if (url.searchParams.get("version")!==version) return json({error:"CATALOG_VERSION_CHANGED",version},409);
      const after = url.searchParams.get("after") || "";
      const limit = Number(url.searchParams.get("limit") || 1000);
      const rows = state.storage.sql.exec<Row>(
        `SELECT s.sku,s.product_name,u.base_units,CASE WHEN u.updated_at>s.updated_at THEN u.updated_at ELSE s.updated_at END AS updated_at
        FROM sku_master s JOIN d167_sku_active a ON a.sku=s.sku LEFT JOIN d173_sku_base_units u ON u.sku=s.sku
        WHERE a.active=1 AND s.sku>? ORDER BY s.sku ASC LIMIT ?`,after,limit+1).toArray();
      const items = rows.slice(0,limit).map(row=>({sku:String(row.sku),product_name:String(row.product_name),base_units:row.base_units ?? null,updated_at:row.updated_at}));
      return json({version,count,items,next_after:rows.length>limit?items[items.length-1].sku:null});
    }
    const change = first(state,"SELECT max_updated_at FROM sku_catalog_meta WHERE id=1");
    // A Web PATCH can reactivate a row without changing its master timestamp.
    // Audit receipts are used only for the last qualifying catalog mutation.
    const patch = first(state,`SELECT created_at FROM audit_log WHERE action='SKU_IMPORT_CHUNK'
      AND CASE WHEN json_valid(metadata_json) THEN
        COALESCE(json_extract(metadata_json,'$.inserted'),0)+COALESCE(json_extract(metadata_json,'$.updated'),0)+COALESCE(json_extract(metadata_json,'$.reactivated'),0)>0 ELSE 0 END
      ORDER BY created_at DESC LIMIT 1`);
    const dataChangedAt = [change.max_updated_at,meta.membership_changed_at,patch.created_at,coverage.unit_updated_at]
      .filter(x=>typeof x==="string" && x.length>0).map(String).sort().pop() || null;
    const agent = first(state,"SELECT complete_at,day_vn,slot FROM d167_sku_jobs WHERE state='DONE' AND complete_at IS NOT NULL ORDER BY complete_at DESC,day_vn DESC,slot DESC LIMIT 1");
    return json({source:"D173_SKU_MASTER",version,count,data_changed_at:dataChangedAt,
      last_agent_success_at:agent.complete_at || null,
      last_agent_day_vn:agent.day_vn || null,
      last_agent_slot:typeof agent.slot==="string"?(agent.slot.startsWith("MANUAL_DELTA_")?"MANUAL_DELTA":agent.slot):null,
      effective_day_vn:day,last_full_day:fullDay || null,day_ready:fullDay===day && count>0,
      base_units_available:count>0 && unitCount===count,base_units_count:unitCount,base_units_missing_count:count-unitCount});
  } catch { return json({error:"INTEGRATION_UNAVAILABLE"},503); }
}
