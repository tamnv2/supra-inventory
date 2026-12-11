import {
  createFirebaseCustomToken, readBearerToken, signAgentLiteGrant, verifyAgentLiteGrant, verifyFirebaseIdToken,
  type AgentLiteGrant, type AgentLiteRole, type FirebaseIdentity,
} from "./auth";
import { agentLiteSessionStore, type AgentLiteClaim } from "./firestore-projection";

interface LiteEnv {
  APP_ENV: string;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_WEB_API_KEY?: string;
  GOOGLE_RUNTIME_SA_JSON?: string;
}
export interface AgentLiteUser {
  user_id: string;
  firebase_uid: string | null;
  employee_code: string | null;
  display_name: string;
  role: string;
  base_role: string;
  status: string;
  firebase_agent_ready: number;
  password_changed_at: string | null;
}
interface AuthDeps<T extends AgentLiteUser> {
  getByUsername: (username: string) => Promise<T | null>;
  getByUid: (uid: string) => Promise<T | null>;
  verifyProof: (user: T, proof: string) => Promise<boolean>;
  exchange: (customToken: string) => Promise<{ id_token: string; refresh_token: string; expires_in: number }>;
}

function reply(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}
function deny(code: string, status: number): never { throw reply({ error: code }, status); }
function eligible<T extends AgentLiteUser>(user: T | null): user is T & { firebase_uid: string; role: AgentLiteRole } {
  return !!user && user.status === "ACTIVE" && !!user.firebase_uid && Number(user.firebase_agent_ready) === 1 &&
    user.role === user.base_role && (user.role === "ADMIN" || user.role === "PICKPACK_ADMIN");
}
function publicLiteUser(user: AgentLiteUser) {
  return { user_id: user.user_id, employee_code: user.employee_code, display_name: user.display_name, role: user.role };
}
function stamp(user: AgentLiteUser): string { return user.password_changed_at || ""; }
function grantMatches(g: AgentLiteGrant, user: AgentLiteUser): boolean {
  return g.uid === user.firebase_uid && g.userId === user.user_id && g.role === user.role && g.passwordStamp === stamp(user);
}
function freshInstance(): string { return "lite-" + crypto.randomUUID().replaceAll("-", ""); }
function requireConfigured(env: LiteEnv): string {
  if (env.APP_ENV !== "beta") deny("LITE_NOT_AVAILABLE", 404);
  if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) deny("LITE_AUTH_UNAVAILABLE", 503);
  return env.GOOGLE_RUNTIME_SA_JSON;
}
async function input(request: Request): Promise<Record<string, unknown>> {
  let raw: string;
  try { raw = await request.text(); } catch { return deny("INVALID_JSON", 400); }
  if (raw.length > 16384) deny("INVALID_JSON", 400);
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) return deny("INVALID_JSON", 400);
    return body;
  } catch (error) { if (error instanceof Response) throw error; return deny("INVALID_JSON", 400); }
}
function stringField(body: Record<string, unknown>, key: string): string {
  return typeof body[key] === "string" ? body[key] as string : "";
}
function assertCurrent(claim: AgentLiteClaim | null, user: AgentLiteUser, instance: string): AgentLiteClaim {
  if (!claim || claim.uid !== user.firebase_uid || claim.userId !== user.user_id || claim.instance !== instance) {
    return deny("LITE_SESSION_REPLACED", 401);
  }
  return claim;
}
function verifiedScope(identity: FirebaseIdentity, user: AgentLiteUser, instance?: string): boolean {
  return identity.sessionChannel === "AGENT_LITE" && identity.uid === user.firebase_uid &&
    identity.liteOperatorRole === user.role && identity.litePasswordStamp === stamp(user) && !!identity.liteInstanceId &&
    (!instance || identity.liteInstanceId === instance);
}

// The verified signed scope plus live user and exact session claim is the only
// entrypoint for future Lite business routes. Never trust a request mode flag.
export async function requireAgentLiteIdentity<T extends AgentLiteUser>(
  request: Request, env: LiteEnv, getByUid: (uid: string) => Promise<T | null>,
): Promise<{ user: T & { firebase_uid: string; role: AgentLiteRole }; identity: FirebaseIdentity; claim: AgentLiteClaim }> {
  requireConfigured(env);
  const token = readBearerToken(request);
  if (!token) return deny("AUTH_REQUIRED", 401);
  let identity: FirebaseIdentity;
  try { identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID); }
  catch { return deny("INVALID_AUTH_TOKEN", 401); }
  if (identity.sessionChannel !== "AGENT_LITE" || !identity.liteInstanceId) return deny("LITE_SESSION_REQUIRED", 403);
  const user = await getByUid(identity.uid);
  if (!eligible(user) || !verifiedScope(identity, user)) return deny("LITE_OPERATOR_REQUIRED", 403);
  const claim = assertCurrent(await agentLiteSessionStore(env).read(identity.uid), user, identity.liteInstanceId);
  return { user, identity, claim };
}
async function issue<T extends AgentLiteUser>(
  env: LiteEnv, deps: AuthDeps<T>, user: T & { firebase_uid: string; role: AgentLiteRole }, instance: string,
) {
  const secret = requireConfigured(env);
  const custom = await createFirebaseCustomToken(secret, user.firebase_uid, {
    app_role: "AGENT_LITE", app_base_role: "AGENT_LITE", app_user_id: user.user_id,
    app_session_channel: "AGENT_LITE", app_session_generation: 0,
    lite_agent_instance_id: instance, lite_operator_role: user.role, lite_password_stamp: stamp(user),
  });
  const exchanged = await deps.exchange(custom);
  const identity = await verifyFirebaseIdToken(exchanged.id_token, env.FIREBASE_PROJECT_ID);
  if (!verifiedScope(identity, user, instance)) deny("LITE_TOKEN_SCOPE_MISMATCH", 503);
  const renewal = await signAgentLiteGrant(secret, {
    purpose: "renewal", uid: user.firebase_uid, userId: user.user_id, role: user.role,
    instance, passwordStamp: stamp(user), machine: "",
  });
  // No Firebase refresh/custom token is ever exposed to the Lite client.
  return { id_token: exchanged.id_token, renewal_grant: renewal,
    expires_in: Math.max(0, Math.min(exchanged.expires_in, (identity.expiresAt || 0) - Math.floor(Date.now() / 1000))),
    session_channel: "AGENT_LITE", agent_instance_id: instance, user: publicLiteUser(user) };
}
async function checkGrant(secret: string, token: string, purpose: AgentLiteGrant["purpose"]): Promise<AgentLiteGrant> {
  try { return await verifyAgentLiteGrant(secret, token, purpose); }
  catch { return deny("LITE_GRANT_INVALID_OR_EXPIRED", 401); }
}
export async function handleAgentLiteAuth<T extends AgentLiteUser>(
  request: Request, env: LiteEnv, deps: AuthDeps<T>,
): Promise<Response> {
  try {
    const secret = requireConfigured(env);
    const path = new URL(request.url).pathname;
    const store = agentLiteSessionStore(env);
    if (path === "/api/agent-lite/session/status") {
      if (request.method !== "GET") return deny("METHOD_NOT_ALLOWED", 405);
      const current = await requireAgentLiteIdentity(request, env, deps.getByUid);
      return reply({ session_channel: "AGENT_LITE", agent_instance_id: current.claim.instance,
        user: publicLiteUser(current.user) });
    }
    if (!["/api/agent-lite/session/login", "/api/agent-lite/session/takeover",
          "/api/agent-lite/session/renew", "/api/agent-lite/session/logout"].includes(path)) {
      return deny("NOT_FOUND", 404);
    }
    if (request.method !== "POST") return deny("METHOD_NOT_ALLOWED", 405);
    const body = await input(request);
    if (path === "/api/agent-lite/session/login") {
      const username = stringField(body, "username").trim().toLowerCase();
      const proof = stringField(body, "password");
      const machine = stringField(body, "machine").trim();
      if (!/^[a-z0-9._-]{1,64}$/.test(username) || !proof || proof.length > 1024 ||
          !machine || machine.length > 160 || /[\x00-\x1f\x7f]/.test(machine)) return deny("INVALID_CREDENTIALS", 401);
      const user = await deps.getByUsername(username);
      if (!eligible(user) || !await deps.verifyProof(user, proof)) return deny("INVALID_CREDENTIALS", 401);
      const previous = await store.read(user.firebase_uid);
      if (previous) {
        if (previous.userId !== user.user_id) return deny("LITE_SESSION_AUTHORITY_MISMATCH", 503);
        const takeover = await signAgentLiteGrant(secret, {
          purpose: "takeover", uid: user.firebase_uid, userId: user.user_id, role: user.role,
          instance: previous.instance, passwordStamp: stamp(user), machine,
        });
        // Explicit confirmation uses this short-lived proof, bound to the
        // observed session, not a client force flag or a replayed OTP.
        return reply({ error: "SESSION_ACTIVE_OTHER_DEVICE", takeover_grant: takeover }, 409);
      }
      const instance = freshInstance();
      const result = await issue(env, deps, user, instance);
      if (!await store.claim(user.firebase_uid, user.user_id, instance, machine, null)) return deny("LITE_SESSION_CHANGED_REAUTH", 409);
      return reply(result);
    }
    if (path === "/api/agent-lite/session/takeover") {
      const g = await checkGrant(secret, stringField(body, "takeover_grant"), "takeover");
      const user = await deps.getByUid(g.uid);
      if (!eligible(user) || !grantMatches(g, user)) return deny("LITE_OPERATOR_REQUIRED", 403);
      const previous = assertCurrent(await store.read(g.uid), user, g.instance);
      const instance = freshInstance();
      const result = await issue(env, deps, user, instance);
      if (!await store.claim(g.uid, user.user_id, instance, g.machine, previous)) return deny("LITE_SESSION_CHANGED_REAUTH", 409);
      return reply(result);
    }
    if (path === "/api/agent-lite/session/renew") {
      const g = await checkGrant(secret, stringField(body, "renewal_grant"), "renewal");
      const user = await deps.getByUid(g.uid);
      if (!eligible(user) || !grantMatches(g, user)) return deny("LITE_OPERATOR_REQUIRED", 403);
      assertCurrent(await store.read(g.uid), user, g.instance);
      return reply(await issue(env, deps, user, g.instance));
    }
    // Protected logout: prove the live account again and delete only the exact
    // observed current claim. An old client can never delete a replacement.
    const current = await requireAgentLiteIdentity(request, env, deps.getByUid);
    const proof = stringField(body, "proof");
    if (!proof || proof.length > 1024 || !await deps.verifyProof(current.user, proof)) return deny("CURRENT_PASSWORD_INVALID", 403);
    if (!await store.release(current.claim)) return deny("LITE_SESSION_REPLACED", 409);
    return reply({ status: "ended" });
  } catch (error) {
    if (error instanceof Response) return error;
    // Never return provider bodies, credentials, signed grants or raw exceptions.
    return reply({ error: "LITE_AUTH_UNAVAILABLE" }, 503);
  }
}
