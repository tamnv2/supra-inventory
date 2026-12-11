import { interactiveSessionError, readBearerToken, verifyFirebaseIdToken, type AppRole, type FirebaseIdentity } from "./auth";

interface ReadApiEnv {
  FIREBASE_PROJECT_ID: string;
  INVENTORY_CORE: DurableObjectNamespace;
}

interface InternalUser {
  user_id: string;
  employee_code?: string | null;
  display_name?: string;
  role: AppRole;
  status: "ACTIVE" | "DISABLED";
  web_session_generation?: number;
  android_session_generation?: number;
  session_channel?: "WEB" | "ANDROID" | "AGENT" | "";
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function core(env: ReadApiEnv): DurableObjectStub {
  return env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName("inventory-core"));
}

async function requireIdentity(request: Request, env: ReadApiEnv): Promise<FirebaseIdentity & { sessionChannel: "WEB" | "ANDROID" | "AGENT" | "" }> {
  const token = readBearerToken(request);
  if (!token) throw json({ error: "AUTH_REQUIRED" }, 401);
  let identity: FirebaseIdentity;
  try {
    identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
  } catch {
    throw json({ error: "INVALID_AUTH_TOKEN" }, 401);
  }
  // E541: never forward Lite into legacy business/read/realtime authority.
  if (identity.sessionChannel === "AGENT_LITE") throw json({ error: "LITE_SESSION_SCOPE_FORBIDDEN" }, 403);
  return { ...identity, sessionChannel: identity.sessionChannel };
}

function authorizedHeaders(identity: FirebaseIdentity): Headers {
  const headers = new Headers();
  headers.set("x-supra-auth-uid", identity.uid);
  headers.set("x-supra-session-channel", identity.sessionChannel);
  headers.set("x-supra-session-generation", String(identity.sessionGeneration));
  if (Number.isFinite(identity.expiresAt)) {
    headers.set("x-supra-auth-expires-at-ms", String(Number(identity.expiresAt) * 1000));
  }
  return headers;
}

async function publicAuthorizedResponse(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.delete("x-supra-internal-user-id");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function authorizedGet(request: Request, env: ReadApiEnv, path: string): Promise<Response> {
  const identity = await requireIdentity(request, env);
  const response = await core(env).fetch(`https://inventory-core.internal${path}`, { headers: authorizedHeaders(identity) });
  return publicAuthorizedResponse(response);
}

async function requireUser(request: Request, env: ReadApiEnv, roles?: AppRole[]): Promise<InternalUser> {
  const identity = await requireIdentity(request, env);
  const response = await core(env).fetch(`https://inventory-core.internal/auth/user-by-firebase-uid?uid=${encodeURIComponent(identity.uid)}`);
  if (!response.ok) throw json({ error: "AUTH_LOOKUP_FAILED" }, 502);
  const payload = (await response.json()) as { user?: InternalUser | null };
  const user = payload.user;
  if (!user || user.status !== "ACTIVE") throw json({ error: "USER_NOT_ACTIVE" }, 403);
  const sessionError = interactiveSessionError(identity, user);
  if (sessionError) throw json({ error: sessionError }, 401);
  if (roles && !roles.includes(user.role)) throw json({ error: "FORBIDDEN" }, 403);
  return { ...user, session_channel: identity.sessionChannel };
}


export async function handleReadApi(request: Request, env: ReadApiEnv): Promise<Response | null> {
  const url = new URL(request.url);

  if (request.method === "POST" && url.pathname === "/api/realtime/ticket") {
    const identity = await requireIdentity(request, env);
    let body: { client_type?: string; app_version?: string } = {};
    try {
      body = (await request.json()) as { client_type?: string; app_version?: string };
    } catch {
      body = {};
    }
    const clientType = String(body.client_type || "").toUpperCase();
    if (!["WEB", "ANDROID"].includes(clientType)) return json({ error: "INVALID_CLIENT_TYPE" }, 400);
    const appVersion = String(body.app_version || "").trim();
    const validVersion = clientType === "ANDROID" ? /^vc[0-9]{1,6}$/.test(appVersion) : /^[0-9]+\.[0-9]+\.[0-9]+$/.test(appVersion);
    if (appVersion && !validVersion) return json({ error: "INVALID_APP_VERSION" }, 400);
    const headers = authorizedHeaders(identity);
    headers.set("content-type", "application/json");
    return core(env).fetch("https://inventory-core.internal/authorized/realtime/ticket", {
      method: "POST",
      headers,
      body: JSON.stringify({ client_type: clientType, app_version: validVersion ? appVersion : "" }),
    });
  }

  if (request.method === "GET" && url.pathname === "/api/realtime/connect") {
    const ticket = String(url.searchParams.get("ticket") || "").trim();
    const headers = new Headers();
    headers.set("Upgrade", request.headers.get("Upgrade") || "");
    headers.set("Connection", request.headers.get("Connection") || "Upgrade");
    return core(env).fetch(`https://inventory-core.internal/realtime/connect?ticket=${encodeURIComponent(ticket)}`, { headers });
  }

  if (request.method === "GET" && url.pathname === "/api/realtime/delta") {
    const params = new URLSearchParams({
      after_seq: url.searchParams.get("after_seq") || "0",
    });
    if (url.searchParams.has("limit")) params.set("limit", url.searchParams.get("limit") || "");
    if (url.searchParams.has("stream_epoch")) params.set("stream_epoch", url.searchParams.get("stream_epoch") || "");
    return authorizedGet(request, env, `/authorized/operational/realtime/delta?${params.toString()}`);
  }

  if (request.method === "GET" && url.pathname === "/api/realtime/presence") {
    return authorizedGet(request, env, "/authorized/read/realtime/presence");
  }

  if (request.method !== "GET") return null;

  if (url.pathname === "/api/reporter/snapshot" || url.pathname === "/api/picker/snapshot") {
    const role = url.pathname === "/api/reporter/snapshot" ? "reporter" : "picker";
    return authorizedGet(request, env, `/authorized/operational/${role}/snapshot${url.search}`);
  }

  // D171 E047 D: session/role check and catalog data read share one DO call.
  if (url.pathname === "/api/skus/catalog-info") {
    return authorizedGet(request, env, "/authorized/read/skus/catalog-info");
  }

  if (url.pathname === "/api/admin/skus/catalog-provenance") {
    return authorizedGet(request, env, "/authorized/read/skus/catalog-provenance");
  }

  if (url.pathname === "/api/skus/catalog") {
    const params = new URLSearchParams();
    if (url.searchParams.has("after")) params.set("after", url.searchParams.get("after") || "");
    if (url.searchParams.has("limit")) params.set("limit", url.searchParams.get("limit") || "");
    return authorizedGet(request, env, `/authorized/read/skus/catalog?${params.toString()}`);
  }

  if (url.pathname === "/api/skus/catalog-delta") {
    const params = new URLSearchParams();
    for (const name of ["since", "after_updated_at", "after_sku", "limit"]) {
      if (url.searchParams.has(name)) params.set(name, url.searchParams.get(name) || "");
    }
    return authorizedGet(request, env, `/authorized/read/skus/catalog-delta?${params.toString()}`);
  }

  if (url.pathname === "/api/reporter/recent") {
    const params = new URLSearchParams();
    if (url.searchParams.has("limit")) params.set("limit", url.searchParams.get("limit") || "");
    if (url.searchParams.has("offset")) params.set("offset", url.searchParams.get("offset") || "");
    if (url.searchParams.has("status")) params.set("status", url.searchParams.get("status") || "");
    if (url.searchParams.has("scope")) params.set("scope", url.searchParams.get("scope") || "");
    if (url.searchParams.has("from")) params.set("from", url.searchParams.get("from") || "");
    if (url.searchParams.has("to")) params.set("to", url.searchParams.get("to") || "");
    if (url.searchParams.has("sku_suffix")) params.set("sku_suffix", url.searchParams.get("sku_suffix") || "");
    if (url.searchParams.get("picker_rows") === "1") params.set("picker_rows", "1");
    if (url.searchParams.get("include_totals") === "1") params.set("include_totals", "1");
    return authorizedGet(request, env, `/authorized/operational/reporter/recent?${params.toString()}`);
  }

  if (url.pathname === "/api/reporter/batch-tickets") {
    const params = new URLSearchParams({ batch_id: url.searchParams.get("batch_id") || "" });
    return authorizedGet(request, env, `/authorized/operational/reporter/batch-tickets?${params.toString()}`);
  }

  return null;
}
