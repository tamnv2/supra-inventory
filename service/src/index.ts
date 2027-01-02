import { pdaManagerRoleAllowed } from "./pda-manager-relay";
import { resolveOfficialLauncherOtaTargetWithTimeout } from "./pda-manager-ota-target";
import { handlePickfaceSkuApi } from "./d173-pickface-sku";
import { handleAgentLiteAuth } from "./d173-agent-lite-auth";
import { verifyD173SqlAuditSignature, D173_SQL_AUDIT_PATH } from "./d173-sql-audit-auth";
import { InventoryCore } from "./core";
import { d173PickerShiftLogoutAtMs, d173PickerShiftIsExpired } from "./d173-picker-shift";
import { checkObppSheetSchema, drainObppSheets, repairObppSheetMirror, recoverObppSheetMirror, resolveObppSheetId } from "./obpp1291-sheets";
import { collectD166Cf } from "./d166-cloudflare-usage";
import { collectVpsUsage } from "./d173-vps-usage";
import { runD173ScheduledMaintenance } from "./d173-background-worker";
import { runD173PickerShiftCron } from "./d173-picker-shift-cron";
import { createFirebaseCustomToken, hashPassword, readBearerToken, verifyFirebaseIdToken, verifyPassword, type AppRole } from "./auth";
import {
  effectiveAuthEmail,
  importPasswordIdentity,
  normalizeAuthEmail,
  signInWithFirebasePassword,
  updateFirebaseIdentity,
  type FirebaseManagedUserSpec,
} from "./firebase-auth-admin";
import { handleBusinessApi } from "./business-api";
import { verifyD167AgentPrimary } from "./d167-sku-ha";
import { handleReadApi } from "./read-api";
import { handleNotificationApi } from "./notification-api";
import { handleUserManagementApi } from "./user-management-api";
import { archiveStatus, runArchive } from "./archive";
import { validateHrSheetSource } from "./hr-source";
import { ROOT_LOG_LIMITS } from "./r2-log-readonly";
import { listRuntimeLogs, readRuntimeLog, uploadRuntimeLog, uploadAgentRuntimeLog, probeLauncherArchiveFolder, resolveRuntimeLogDayForAgent, collectD173AgentDriveEvidence } from "./runtime-logs";
import { readBoundedJsonBody } from "./runtime-log-payload";
import { collectSystemStatus } from "./system-status";
import { handleSystemResetApi } from "./system-reset";
import { sendProjectEmail } from "./google-mail";
import { buildConfirmIncidentMail, verifyIncidentReporter } from "./d173-confirm-incident";
import {
  PrivilegedAuthError,
  isPrivilegedOneTimeUser,
  privilegedLoginName,
  sendPrivilegedOneTimeCode,
  verifyPrivilegedProof,
  verifyPrivilegedAgentProof,
  verifyCurrentAuthenticationProof,
} from "./privileged-auth";
import { latestAgentAppRelease, latestAgentBrowserBundle, latestLauncherRelease, latestPdaAppRelease, redirectLatestAgentBrowserBundle, redirectLatestAgentBrowserChecksum, redirectLatestAgentChecksum, redirectLatestAgentExe, redirectLatestLauncherApk, redirectLatestLauncherChecksum, redirectLatestPdaApk, redirectPublicPdaApk, redirectLatestPdaChecksum } from "./app-tools";
import { handleD119Internal } from "./internal-d119";
import { clearPickerNotificationTargets, deleteLiteNotificationTargetIfUnchanged, mirrorPickerNotificationTarget, publishAgentSupportLogRequest, publishAgentRemoteCommand, publishPickerSessionRevocation, publishPickerShiftCutoffRevocation, readLiteSessionRoster, reconcileRecentAgentKicks, refreshPickerProjectionBestEffort } from "./firestore-projection";
import { maybeRunRelayAuditExport } from "./relay-audit";
import { handlePdaRegistryApi, reconcilePdaRegistrySheet } from "./pda-registry";
import { ensureDailyLauncherPassword, handleLauncherPasswordApi, shouldRetryDailyLauncherPassword, PROJECT_ADMIN_EMAIL } from "./launcher-password";
import { handleLauncherDiagnosticLog } from "./launcher-diagnostics";
import { resolveLauncherManifest, validateLauncherRules, loadLauncherUpdateConfig, verifyLauncherOwnerApproval } from "./launcher-update-policy";
import { handlePdaManagementDiagnosticLog } from "./pda-management-diagnostics";
import { handlePublicInfoPage } from "./public-pages";
import { sendFcmNotifications } from "./fcm";
import {
  confirmHrPending,
  ensureHrDriveWatch,
  handleHrDriveWatchNotification,
  processHrSnapshot,
  readHrEventState,
} from "./hr-event-sync";


export { InventoryCore };

interface Env {
  D173_PICKFACE_SKU_KEY_SHA256?: string;
  APP_ENV: string;
  PROJECT_KEY: string;
  FIREBASE_PROJECT_ID: string;
  FIREBASE_WEB_API_KEY?: string;
  INVENTORY_CORE: DurableObjectNamespace;
  ASSETS?: Fetcher;
  GOOGLE_RUNTIME_SA_JSON?: string;
  GOOGLE_DRIVE_OAUTH_CLIENT_ID?: string;
  GOOGLE_DRIVE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_OAUTH_REDIRECT_URI?: string;
  GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN?: string;
  ROOT_BOOTSTRAP_PASSWORD?: string;
  VPS_TOTP_SECRET?: string;
  PICKER_DEFAULT_PASSWORD?: string;
  ARCHIVE_SHEET_ID?: string;
  PDA_REGISTRY_SHEET_ID?: string;
  D172_OBPP_SHEET_ID?: string;
  RETENTION_DAYS?: string;
  LOGS_FOLDER_ID?: string;
  LAUNCHER_LOGS_FOLDER_ID?: string;
  R2_LOG_ARCHIVE?: R2Bucket;
  ARCHIVE_FOLDER_ID?: string;
  EXPORTS_FOLDER_ID?: string;
  SOURCE_COMMIT?: string;
  LOAD_TEST_TOKEN?: string;
  D166_CF_READ_TOKEN?: string;
  D173_CF_EMAIL_ANALYTICS_READ?: string;
  D173_CF_ZONE_ID?: string;
  D166_CF_ACCOUNT_ID?: string;
  // D166 Owner-gated version floor. Unset or 0 means updates stay optional.
  PDA_MIN_VERSION_CODE_BETA?: string;
}

interface InternalUser {
  user_id: string;
  firebase_uid: string | null;
  employee_code: string | null;
  display_name: string;
  contractor_name: string | null;
  shortage_reporting_enabled: number;
  shortage_reporting_revision: number;
  role: AppRole;
  base_role: AppRole;
  role_override: AppRole | null;
  status: "ACTIVE" | "DISABLED";
  password_salt: string | null;
  password_hash: string | null;
  password_changed_at: string | null;
  auth_email: string | null;
  firebase_password_ready: number;
  firebase_agent_ready: number;
  session_generation: number;
  session_started_at: string | null;
  web_session_generation: number;
  web_session_device_id: string | null;
  web_session_started_at: string | null;
  android_session_generation: number;
  android_session_device_id: string | null;
  android_session_started_at: string | null;
}

interface FirebaseExchangeResponse {
  idToken?: string;
  refreshToken?: string;
  expiresIn?: string;
  localId?: string;
  error?: { message?: string };
}

interface FirebaseRefreshResponse {
  id_token?: string;
  refresh_token?: string;
  expires_in?: string;
  user_id?: string;
  error?: { message?: string };
}

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/gmail.send";
const OAUTH_STATE_COOKIE = "inventory_oauth_state";
const CORE_OBJECT_NAME = "inventory-core";
const dndDiagnosticLastUpload = new Map<string, number>();

function dndDiagnosticString(value: unknown, max = 300): string {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
}

function dndDiagnosticRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const REQUIRED_RUNTIME_BINDINGS = [
  "GOOGLE_RUNTIME_SA_JSON",
  "GOOGLE_DRIVE_OAUTH_CLIENT_ID",
  "GOOGLE_DRIVE_OAUTH_CLIENT_SECRET",
  "GOOGLE_DRIVE_OAUTH_REDIRECT_URI",
  "GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN",
  "FIREBASE_PROJECT_ID",
  "FIREBASE_WEB_API_KEY",
] as const;

function json(payload: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return new Response(JSON.stringify(payload, null, 2), { status, headers });
}

function html(body: string, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
  return new Response(body, { status, headers });
}

function randomState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashRecoveryToken(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(request: Request, name: string): string | null {
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return null;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function oauthBindingsReady(env: Env): boolean {
  return Boolean(env.GOOGLE_DRIVE_OAUTH_CLIENT_ID && env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET && env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI);
}

function coreStub(env: Env): DurableObjectStub {
  return env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName(CORE_OBJECT_NAME));
}

async function coreJson<T>(env: Env, path: string, init?: RequestInit): Promise<T> {
  const response = await coreStub(env).fetch(`https://inventory-core.internal${path}`, init);
  const payload = (await response.json()) as T;
  if (!response.ok) throw new Error(`core_http_${response.status}`);
  return payload;
}

async function migrationCoreJson(env: Env, path: string, init?: RequestInit): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await coreStub(env).fetch(`https://inventory-core.internal${path}`, init);
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, payload };
}

async function coreStatusJson(env: Env, path: string, init?: RequestInit): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await coreStub(env).fetch(`https://inventory-core.internal${path}`, init);
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, payload };
}

function aiLogToken(request: Request): string {
  return String(request.headers.get("x-supra-ai-log-token") || "").trim();
}


async function r2LogTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function r2LogCapabilityToken(request: Request): string {
  return String(request.headers.get("x-supra-log-capability") || "").trim();
}

function r2LogPublicRecord(record: Record<string, unknown>): Record<string, unknown> {
  const { object_key: _objectKey, ...publicRecord } = record;
  return publicRecord;
}

// Export continuation uses the same stable (effective_at, log_id) position as the
// journal list. A call still caps at ROOT_LOG_LIMITS.maxRecords / maxExportBytes;
// when it truncates, next_cursor points after the last record actually included.
function r2LogKeysetCursor(record: Record<string, unknown> | undefined): string | null {
  const id = String(record?.id || "");
  const raw = String(record?.effective_at || record?.generated_at || record?.received_at || "");
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && /^local_[a-f0-9]{32}$/.test(id) ? `k1:${ms}:${id}` : null;
}

async function r2LogObjectBody(env: Env, record: Record<string, unknown>): Promise<Uint8Array> {
  const objectKey = String(record.object_key || ""); const expected = String(record.content_sha256 || "").toLowerCase();
  if (!env.R2_LOG_ARCHIVE || !/^v2\/[A-Z]+\/[a-f0-9]{32,64}\.json\.gz$/.test(objectKey) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("R2_OBJECT_UNAVAILABLE");
  const object = await env.R2_LOG_ARCHIVE.get(objectKey); if (!object) throw new Error("R2_OBJECT_UNAVAILABLE");
  const body = new Uint8Array(await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const actual = await r2LogTokenHash(new TextDecoder().decode(body));
  if (actual !== expected) throw new Error("R2_OBJECT_INTEGRITY_FAILED");
  return body;
}

async function validateRootR2Capability(env: Env, request: Request): Promise<{ capability_id: string; actor_id: string; expires_at: string }> {
  // The R2 journal stays ROOT-only: role plus the stored base_role must both be
  // ROOT. /api/admin/logs is a different, existing grant and is never a reason to
  // widen archive reads; an AI reader gets its own scoped grant instead.
  const operator = await requireUser(request, env, ["ROOT"]);
  if (operator.base_role !== "ROOT") throw new Response(JSON.stringify({ error: "ROOT_REQUIRED" }), { status: 403, headers: { "content-type": "application/json" } });
  const token = r2LogCapabilityToken(request); if (!token || token.length > 8192) throw new Response(JSON.stringify({ error: "CAPABILITY_REQUIRED" }), { status: 401, headers: { "content-type": "application/json" } });
  const result = await coreJson<{ capability_id: string; actor_id: string; expires_at: string }>(env, "/runtime-logs/root-r2/validate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token_sha256: await r2LogTokenHash(token) }) });
  if (result.actor_id !== operator.user_id) throw new Response(JSON.stringify({ error: "CAPABILITY_ACTOR_MISMATCH" }), { status: 403, headers: { "content-type": "application/json" } });
  return result;
}

async function auditRootR2Log(env: Env, capability: { capability_id: string; actor_id: string }, action: string, exportId: string, fingerprint: string, records: number, bytes: number): Promise<void> {
  await coreJson(env, "/runtime-logs/root-r2/audit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ export_id: exportId, capability_id: capability.capability_id, actor_id: capability.actor_id, action, query_fingerprint: fingerprint, record_count: records, byte_count: bytes }) });
}

type AndroidOperatingWindowPayload = {
  is_open: boolean;
  server_now_ms: number;
  closes_at_ms: number | null;
  schedule_key?: string;
  schedule_version?: number;
  decision?: string | null;
  projection_open_until_ms?: number | null;
  normal_window_open?: boolean;
  overtime_open?: boolean;
  early_start_open?: boolean;
  overtime_until_ms?: number | null;
  start_minutes?: number;
  end_minutes?: number;
  overtime_cutoff_minutes?: number;
};

async function androidOperatingWindow(env: Env): Promise<AndroidOperatingWindowPayload> {
  return coreJson<AndroidOperatingWindowPayload>(env, "/notifications/alert-window/reconcile");
}

async function checkCore(env: Env, path = "/health"): Promise<{
  ok: boolean;
  status: string;
  schema_version?: number;
  expected_schema_version?: number;
  operational_v2?: { ready?: boolean; schema_version?: number; expected_schema_version?: number };
  root_password_initialized?: boolean;
}> {
  try {
    const payload = await coreJson<{
      status?: string;
      schema_version?: number;
      expected_schema_version?: number;
      operational_v2?: { ready?: boolean; schema_version?: number; expected_schema_version?: number };
      root_password_initialized?: boolean;
    }>(env, path);
    return {
      ok:
        payload.status === "ok" &&
        payload.schema_version === payload.expected_schema_version &&
        payload.operational_v2?.ready === true,
      status: payload.status || "unknown",
      schema_version: payload.schema_version,
      expected_schema_version: payload.expected_schema_version,
      operational_v2: payload.operational_v2,
      root_password_initialized: payload.root_password_initialized,
    };
  } catch {
    return { ok: false, status: "unavailable" };
  }
}

async function getUserByUsername(env: Env, username: string): Promise<InternalUser | null> {
  const payload = await coreJson<{ user: InternalUser | null }>(env, `/auth/user-by-username?username=${encodeURIComponent(username)}`);
  return payload.user;
}

async function getUserByManagerLogin(env: Env, username: string): Promise<InternalUser | null> {
  const payload = await coreJson<{ user: InternalUser | null }>(env, `/auth/user-by-manager-login?username=${encodeURIComponent(username)}`);
  return payload.user;
}

async function getUserById(env: Env, userId: string): Promise<InternalUser | null> {
  const payload = await coreJson<{ user: InternalUser | null }>(env, `/auth/user-by-id?user_id=${encodeURIComponent(userId)}`);
  return payload.user;
}

async function getUserByFirebaseUid(env: Env, uid: string): Promise<InternalUser | null> {
  const payload = await coreJson<{ user: InternalUser | null }>(env, `/auth/user-by-firebase-uid?uid=${encodeURIComponent(uid)}`);
  return payload.user;
}

async function savePassword(env: Env, userId: string, password: string): Promise<void> {
  const derived = await hashPassword(password);
  await coreJson(env, "/auth/set-password", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: userId, password_salt: derived.salt, password_hash: derived.hash }),
  });
}

async function ensureFirebaseUid(env: Env, user: InternalUser): Promise<string> {
  if (user.firebase_uid) return user.firebase_uid;
  const uid = user.user_id;
  await coreJson(env, "/auth/link-firebase-uid", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: user.user_id, firebase_uid: uid }),
  });
  return uid;
}

function randomOpaquePassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function retirePrivilegedStaticPassword(env: Env, original: InternalUser): Promise<InternalUser> {
  if (!isPrivilegedOneTimeUser(original)) return original;
  const uid = await ensureFirebaseUid(env, original);

  if ((original.password_hash || original.password_salt) && Number(original.firebase_password_ready || 0) === 1) {
    if (!env.GOOGLE_RUNTIME_SA_JSON) throw new Error("AUTH_RUNTIME_NOT_CONFIGURED");
    await updateFirebaseIdentity(
      env.GOOGLE_RUNTIME_SA_JSON,
      env.FIREBASE_PROJECT_ID,
      firebaseUserSpec(original, uid),
      { password: randomOpaquePassword() },
    );
  }

  if (original.password_hash || original.password_salt || Number(original.firebase_password_ready || 0) !== 1) {
    const retired = await coreJson<{ user?: InternalUser | null }>(env, "/auth/retire-static-password", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: original.user_id }),
    });
    return retired.user || (await getUserById(env, original.user_id)) || {
      ...original,
      firebase_uid: uid,
      password_hash: null,
      password_salt: null,
      firebase_password_ready: 1,
      firebase_agent_ready: original.base_role === "ADMIN" ? 1 : original.firebase_agent_ready,
    };
  }

  return original.firebase_uid ? original : { ...original, firebase_uid: uid };
}

function privilegedAuthErrorResponse(error: unknown): Response {
  if (error instanceof PrivilegedAuthError) {
    return json({
      error: error.code,
      message: error.message,
      ...(error.retryAfterSeconds > 0 ? { retry_after_seconds: error.retryAfterSeconds } : {}),
      ...(error.correlationId ? { correlation_id: error.correlationId } : {}),
      ...(error.cooldownSeconds > 0 ? { cooldown_seconds: error.cooldownSeconds } : {}),
      ...(error.code === "PRIVILEGED_CODE_EMAIL_FAILED" ? { delivery_status: "failed" } : {}),
    }, error.status);
  }
  return json({ error: "PRIVILEGED_AUTH_UNAVAILABLE", message: "Không xử lý được xác thực một lần." }, 503);
}

async function requestPrivilegedCode(request: Request, env: Env): Promise<Response> {
  let body: { username?: string } = {};
  try { body = (await request.json()) as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400); }
  const username = String(body.username || "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{1,64}$/.test(username)) return json({ error: "PRIVILEGED_ACCOUNT_REQUIRED" }, 400);
  let user = await getUserByUsername(env, username);
  if (!user || !isPrivilegedOneTimeUser(user)) return json({ error: "PRIVILEGED_ACCOUNT_REQUIRED" }, 404);
  try {
    user = await retirePrivilegedStaticPassword(env, user);
    const issued = await sendPrivilegedOneTimeCode(env, user, false);
    return json({
      status: "code_sent",
      expires_at: issued.expires_at,
      correlation_id: issued.correlation_id,
      delivery: { channel: issued.delivery.channel, status: issued.delivery.status },
      delivery_status: issued.delivery.status,
      cooldown_seconds: 60,
      message: "Đã gửi mật khẩu một lần tới email quản trị.",
    }, 202);
  } catch (error) {
    return privilegedAuthErrorResponse(error);
  }
}

async function privilegedAgentLogin(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) return json({ error: "AUTH_RUNTIME_NOT_CONFIGURED" }, 503);
  let body: { username?: string; password?: string } = {};
  try { body = (await request.json()) as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400); }
  const username = String(body.username || "").trim().toLowerCase();
  const proof = String(body.password || "");
  let user = await getUserByUsername(env, username);
  if (!user || !isPrivilegedOneTimeUser(user)) {
    return json({ error: "INVALID_CREDENTIALS" }, 401);
  }
  const agentRoleAllowed =
    (user.base_role === "ADMIN" && user.role === "ADMIN") ||
    (user.base_role === "PICKPACK_ADMIN" && user.role === "PICKPACK_ADMIN");
  if (!agentRoleAllowed) {
    return json({
      error: "AGENT_ROLE_REQUIRED",
      message: "Tài khoản này không có quyền Agent hiện hành.",
    }, 403);
  }

  try {
    user = await retirePrivilegedStaticPassword(env, user);
    const verified = await verifyPrivilegedAgentProof(env, user, proof);
    if (!verified.valid) return json({ error: "INVALID_CREDENTIALS" }, 401);
    const uid = await ensureFirebaseUid(env, user);
    const customToken = await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, uid, {
      app_role: user.role,
      app_base_role: user.base_role,
      app_user_id: user.user_id,
      employee_code: user.employee_code || "",
      app_session_channel: "AGENT",
      app_session_generation: 0,
    });
    const session = await exchangeCustomToken(env, customToken);
    await coreJson(env, "/auth/record-successful-login", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: user.user_id, channel: "AGENT" }),
    });
    return json({ ...session, user: publicUser(user), session_channel: "AGENT", mode:verified.mode, next_code_sent:verified.next_code_sent });
  } catch (error) {
    if (error instanceof PrivilegedAuthError) return privilegedAuthErrorResponse(error);
    return json({ error: "INVALID_CREDENTIALS" }, 401);
  }
}

// E185: password/one-time proof is checked by the Worker against the exact
// authenticated Agent identity. Never trust a client-side confirmation alone.
async function verifyAgentControlProof(env: Env, operator: InternalUser, proof: string): Promise<boolean> {
  if (!proof || proof.length > 1024) return false;
  if (isPrivilegedOneTimeUser(operator)) {
    const result = await verifyPrivilegedProof(env, operator, proof, true);
    return result.valid === true;
  }
  if (!env.FIREBASE_WEB_API_KEY || !operator.firebase_uid) return false;
  try {
    const spec = firebaseUserSpec(operator, operator.firebase_uid);
    const login = await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY, effectiveAuthEmail(spec), proof);
    return login.localId === operator.firebase_uid;
  } catch { return false; }
}

async function privilegedAgentReauth(request: Request, env: Env): Promise<Response> {
  const user = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
  if (!isPrivilegedOneTimeUser(user)) return json({ error: "PRIVILEGED_ACCOUNT_REQUIRED" }, 403);
  let body: { proof?: string } = {};
  try { body = (await request.json()) as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400); }
  try {
    const verified = await verifyPrivilegedAgentProof(env, user, String(body.proof || ""));
    if (!verified.valid) return json({ error: "CURRENT_PASSWORD_INVALID", message: "Mã xác thực không hợp lệ." }, 403);
    return json({ status: "verified", mode: verified.mode, next_code_sent:verified.next_code_sent });
  } catch (error) {
    return privilegedAuthErrorResponse(error);
  }
}

function sessionAuthorityError(identity: Awaited<ReturnType<typeof verifyFirebaseIdToken>>, user: InternalUser): string | null {
  if (user.base_role === "OBPP_COORDINATOR" || user.role === "OBPP_COORDINATOR") return "CLIENT_ROLE_NOT_ALLOWED";
  if (identity.sessionChannel === "AGENT") {
    if (user.role === "ADMIN" && user.base_role === "ADMIN") return null;
    if (user.role === "PICKPACK_ADMIN" && user.base_role === "PICKPACK_ADMIN") return null;
    return "AGENT_ROLE_REQUIRED";
  }
  if (identity.sessionChannel === "ANDROID" && (user.base_role === "ROOT" || user.base_role === "PICKPACK_ADMIN")) return "CLIENT_ROLE_NOT_ALLOWED";
  if (identity.sessionChannel !== "WEB" && identity.sessionChannel !== "ANDROID") return "SESSION_UPGRADE_REQUIRED";
  const expected = identity.sessionChannel === "WEB"
    ? Number(user.web_session_generation || 0)
    : Number(user.android_session_generation || 0);
  if (!identity.sessionGeneration || identity.sessionGeneration !== expected) return "SESSION_REPLACED";
  if (identity.sessionChannel === "ANDROID" && user.base_role === "PICKER" &&
      d173PickerShiftIsExpired(user.android_session_started_at, Date.now())) return "PICKER_SHIFT_ENDED";
  return null;
}

function firebaseUserSpec(user: InternalUser, uid: string): FirebaseManagedUserSpec {
  return {
    uid,
    userId: user.user_id,
    employeeCode: user.employee_code,
    displayName: user.display_name,
    role: user.base_role,
    status: user.status,
    authEmail: user.auth_email,
    passwordSalt: user.password_salt,
    passwordHash: user.password_hash,
  };
}

async function ensureFirebasePasswordReady(env: Env, original: InternalUser): Promise<InternalUser> {
  if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) throw new Error("AUTH_RUNTIME_NOT_CONFIGURED");
  let user = original;
  if (!user.password_hash || !user.password_salt) {
    let bootstrapPassword: string | null = null;
    if (user.base_role === "ROOT" && user.user_id === "root" && env.ROOT_BOOTSTRAP_PASSWORD) {
      bootstrapPassword = env.ROOT_BOOTSTRAP_PASSWORD;
    } else if (user.base_role === "PICKER") {
      bootstrapPassword = env.PICKER_DEFAULT_PASSWORD || env.ROOT_BOOTSTRAP_PASSWORD || null;
    }
    if (!bootstrapPassword) throw new Error("PASSWORD_NOT_INITIALIZED");
    await savePassword(env, user.user_id, bootstrapPassword);
    user = (await getUserById(env, user.user_id))!;
  }

  const uid = await ensureFirebaseUid(env, user);
  if (Number(user.firebase_password_ready || 0) !== 1) {
    const imported = await importPasswordIdentity(
      env.GOOGLE_RUNTIME_SA_JSON,
      env.FIREBASE_PROJECT_ID,
      firebaseUserSpec(user, uid),
    );
    await coreJson(env, "/auth/firebase-password-ready", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: user.user_id, firebase_uid: uid, auth_email: imported.email }),
    });
    user = (await getUserById(env, user.user_id))!;
  }
  return user;
}

async function ensureAgentFirebaseReady(env: Env, user: InternalUser): Promise<void> {
  if (!env.GOOGLE_RUNTIME_SA_JSON) throw new Error("AUTH_RUNTIME_NOT_CONFIGURED");
  const realAgentOperator =
    (user.base_role === "ADMIN" && user.role === "ADMIN") ||
    (user.base_role === "PICKPACK_ADMIN" && user.role === "PICKPACK_ADMIN");
  if (!realAgentOperator) throw new Error("AGENT_OPERATOR_REQUIRED");
  if (!user.password_hash || !user.password_salt || !user.firebase_uid) throw new Error("AGENT_PASSWORD_NOT_READY");
  if (Number(user.firebase_agent_ready || 0) === 1) return;

  // D100: Agent uses the same Firebase UID as Web/App. This update only
  // normalizes the Firebase password identifier to the deterministic
  // username-derived address; recovery email remains InventoryCore metadata.
  await updateFirebaseIdentity(
    env.GOOGLE_RUNTIME_SA_JSON,
    env.FIREBASE_PROJECT_ID,
    firebaseUserSpec(user, String(user.firebase_uid)),
  );
  await coreJson(env, "/auth/firebase-agent-ready", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: user.user_id }),
  });
}

async function migrateActiveAdminFirebaseCredentials(env: Env): Promise<{ migrated: number; failed: number; remaining: number; agent_migrated: number; agent_failed: number; agent_remaining: number }> {
  if (!env.GOOGLE_RUNTIME_SA_JSON) return { migrated: 0, failed: 1, remaining: 0, agent_migrated: 0, agent_failed: 1, agent_remaining: 0 };

  let privilegedFailed = 0;
  for (const login of ["root", "admin", "tamnv2"]) {
    try {
      const account = await getUserByUsername(env, login);
      if (account && isPrivilegedOneTimeUser(account)) await retirePrivilegedStaticPassword(env, account);
    } catch {
      privilegedFailed += 1;
    }
  }

  const candidates = await coreJson<{ items: InternalUser[]; count: number }>(
    env,
    "/auth/firebase-migration-candidates?role=ADMIN&limit=50",
  );
  let migrated = 0;
  let failed = privilegedFailed;
  for (const candidate of candidates.items || []) {
    try {
      await ensureFirebasePasswordReady(env, candidate);
      migrated += 1;
    } catch {
      failed += 1;
    }
  }
  const remaining = await coreJson<{ count: number }>(
    env,
    "/auth/firebase-migration-candidates?role=ADMIN&limit=1",
  );

  const [adminAgentCandidates, pickPackAgentCandidates] = await Promise.all([
    coreJson<{ items: InternalUser[]; count: number }>(
      env,
      "/auth/firebase-migration-candidates?role=ADMIN&channel=AGENT&limit=50",
    ),
    coreJson<{ items: InternalUser[]; count: number }>(
      env,
      "/auth/firebase-migration-candidates?role=PICKPACK_ADMIN&channel=AGENT&limit=50",
    ),
  ]);
  const agentCandidates = [
    ...(adminAgentCandidates.items || []),
    ...(pickPackAgentCandidates.items || []),
  ].slice(0, 100);
  let agentMigrated = 0;
  let agentFailed = 0;
  for (const original of agentCandidates) {
    try {
      const prepared = Number(original.firebase_password_ready || 0) === 1
        ? original
        : await ensureFirebasePasswordReady(env, original);
      const refreshed = (await getUserById(env, prepared.user_id)) || prepared;
      await ensureAgentFirebaseReady(env, refreshed);
      agentMigrated += 1;
    } catch {
      agentFailed += 1;
    }
  }
  const [adminAgentRemaining, pickPackAgentRemaining] = await Promise.all([
    coreJson<{ count: number }>(
      env,
      "/auth/firebase-migration-candidates?role=ADMIN&channel=AGENT&limit=1",
    ),
    coreJson<{ count: number }>(
      env,
      "/auth/firebase-migration-candidates?role=PICKPACK_ADMIN&channel=AGENT&limit=1",
    ),
  ]);
  const agentRemaining = { count: Number(adminAgentRemaining.count || 0) + Number(pickPackAgentRemaining.count || 0) };
  return {
    migrated,
    failed,
    remaining: Number(remaining.count || 0),
    agent_migrated: agentMigrated,
    agent_failed: agentFailed,
    agent_remaining: Number(agentRemaining.count || 0),
  };
}

async function closeUserRealtime(env: Env, userId: string, channel?: "WEB" | "ANDROID", reason = "session-replaced", sessionGeneration = 0): Promise<void> {
  try {
    await coreStub(env).fetch("https://inventory-core.internal/realtime/close-user", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: userId, client_type: channel || "", reason, session_generation: sessionGeneration }),
    });
  } catch {
    // HTTP auth generation remains authoritative even if an old socket closes on its next lifecycle edge.
  }
}

async function activateInteractiveSession(
  env: Env,
  userId: string,
  channel: "WEB" | "ANDROID",
  deviceId: string,
  force: boolean,
): Promise<{ generation: number; replaced: boolean; pickerShiftLogoutAtMs: number | null } | { conflict: true }> {
  const response = await coreStub(env).fetch("https://inventory-core.internal/auth/activate-session", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: userId, channel, device_id: deviceId, force }),
  });
  const payload = (await response.json()) as { error?: string; session_generation?: number; replaced_other_device?: boolean; picker_shift_logout_at_ms?: number | null };
  if (response.status === 409 && payload.error === "SESSION_ACTIVE_OTHER_DEVICE") return { conflict: true };
  if (!response.ok) throw new Error(`core_http_${response.status}`);
  await closeUserRealtime(env, userId, channel);
  return {
    generation: Math.max(1, Number(payload.session_generation || 0)),
    replaced: Boolean(payload.replaced_other_device),
    pickerShiftLogoutAtMs: Number.isFinite(payload.picker_shift_logout_at_ms) ? Number(payload.picker_shift_logout_at_ms) : null,
  };
}

async function requireUser(request: Request, env: Env, roles?: AppRole[]): Promise<InternalUser> {
  const token = readBearerToken(request);
  if (!token) throw new Response(JSON.stringify({ error: "AUTH_REQUIRED" }), { status: 401, headers: { "content-type": "application/json" } });
  let identity;
  try {
    identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
  } catch {
    throw new Response(JSON.stringify({ error: "INVALID_AUTH_TOKEN" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  const user = await getUserByFirebaseUid(env, identity.uid);
  if (!user || user.status !== "ACTIVE") throw new Response(JSON.stringify({ error: "USER_NOT_ACTIVE" }), { status: 403, headers: { "content-type": "application/json" } });
  if (user.base_role === "OBPP_COORDINATOR" || user.role === "OBPP_COORDINATOR") throw new Response(JSON.stringify({ error: "CLIENT_ROLE_NOT_ALLOWED" }), { status: 403, headers: { "content-type": "application/json" } });
  const sessionError = sessionAuthorityError(identity, user);
  if (sessionError) throw new Response(JSON.stringify({ error: sessionError }), { status: 401, headers: { "content-type": "application/json" } });
  if (roles && !roles.includes(user.role)) throw new Response(JSON.stringify({ error: "FORBIDDEN" }), { status: 403, headers: { "content-type": "application/json" } });
  if (
    identity.sessionChannel === "ANDROID" &&
    roles &&
    roles.length > 0 &&
    roles.every((role) => role === "ADMIN" || role === "PICKPACK_ADMIN" || role === "ROOT")
  ) {
    throw new Response(JSON.stringify({ error: "MANAGEMENT_WEB_ONLY" }), { status: 403, headers: { "content-type": "application/json" } });
  }
  return user;
}

function isRevokedPickerAndroidSessionEndLog(body: Record<string, unknown>): boolean {
  return (
    String(body.source || "").trim().toUpperCase() === "ANDROID" &&
    String(body.severity || "").trim().toUpperCase() === "INFO" &&
    String(body.reason || "").trim().toLowerCase() === "session_end_logout"
  );
}

async function requireRuntimeLogUser(
  request: Request,
  env: Env,
  body: Record<string, unknown>,
): Promise<InternalUser> {
  const token = readBearerToken(request);
  if (!token) throw new Response(JSON.stringify({ error: "AUTH_REQUIRED" }), { status: 401, headers: { "content-type": "application/json" } });
  let identity;
  try {
    identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
  } catch {
    throw new Response(JSON.stringify({ error: "INVALID_AUTH_TOKEN" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  const user = await getUserByFirebaseUid(env, identity.uid);
  if (!user || user.status !== "ACTIVE") {
    throw new Response(JSON.stringify({ error: "USER_NOT_ACTIVE" }), { status: 403, headers: { "content-type": "application/json" } });
  }

  const sessionError = sessionAuthorityError(identity, user);
  if (!sessionError) return user;

  // D163: a forced Picker logout revokes Android authority before vc97 can upload
  // its final session bundle. Keep business authority revoked, but allow exactly
  // one-generation-old Android Picker identity to write only the sanitized
  // INFO/session_end_logout log. No other route or log reason receives this grace.
  const currentGeneration = Math.max(0, Number(user.android_session_generation || 0));
  const tokenGeneration = Math.max(0, Number(identity.sessionGeneration || 0));
  const revokedSessionEndGrace =
    sessionError === "SESSION_REPLACED" &&
    identity.sessionChannel === "ANDROID" &&
    user.base_role === "PICKER" &&
    tokenGeneration > 0 &&
    currentGeneration === tokenGeneration + 1 &&
    isRevokedPickerAndroidSessionEndLog(body);

  if (!revokedSessionEndGrace) {
    throw new Response(JSON.stringify({ error: sessionError }), { status: 401, headers: { "content-type": "application/json" } });
  }
  return user;
}

async function requireAgentUser(request: Request, env: Env, roles: AppRole[] = ["ADMIN", "PICKPACK_ADMIN"]): Promise<InternalUser> {
  const token = readBearerToken(request);
  if (!token) throw new Response(JSON.stringify({ error: "AUTH_REQUIRED" }), { status: 401, headers: { "content-type": "application/json" } });
  let identity;
  try {
    identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
  } catch {
    throw new Response(JSON.stringify({ error: "INVALID_AUTH_TOKEN" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  const user = await getUserByFirebaseUid(env, identity.uid);
  if (!user || user.status !== "ACTIVE") throw new Response(JSON.stringify({ error: "USER_NOT_ACTIVE" }), { status: 403, headers: { "content-type": "application/json" } });
  if (user.base_role === "OBPP_COORDINATOR" || user.role === "OBPP_COORDINATOR") throw new Response(JSON.stringify({ error: "CLIENT_ROLE_NOT_ALLOWED" }), { status: 403, headers: { "content-type": "application/json" } });

  // Agent signs in directly with the dedicated synthetic Firebase password identity.
  // Those refreshable ID tokens intentionally carry the persistent role/user claims
  // but no WEB/ANDROID interactive-session channel. Never relax requireUser(): only
  // /api/agent/* endpoints may accept this channel-less Agent identity.
  if (identity.sessionChannel !== "" && identity.sessionChannel !== "AGENT") {
    throw new Response(JSON.stringify({ error: "AGENT_SESSION_REQUIRED" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  if (Number(user.firebase_agent_ready || 0) !== 1 ||
      user.base_role !== user.role ||
      (user.role !== "ADMIN" && user.role !== "PICKPACK_ADMIN")) {
    throw new Response(JSON.stringify({ error: "AGENT_OPERATOR_REQUIRED" }), { status: 403, headers: { "content-type": "application/json" } });
  }
  if (roles.length && !roles.includes(user.role)) {
    throw new Response(JSON.stringify({ error: "FORBIDDEN" }), { status: 403, headers: { "content-type": "application/json" } });
  }
  return user;
}

async function authorizedAgentRead(request: Request, env: Env, operation: string): Promise<Response> {
  const token = readBearerToken(request);
  if (!token) return json({ error: "AUTH_REQUIRED" }, 401);
  let identity;
  try { identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID); }
  catch { return json({ error: "INVALID_AUTH_TOKEN" }, 401); }
  const target = new URL("https://inventory-core.internal/authorized/agent/read" + new URL(request.url).search);
  target.searchParams.set("operation", operation);
  // Only verified identity enters the private boundary. Core repeats the live
  // Agent/base-role/firebase_agent_ready rules before executing the read.
  return coreStub(env).fetch(target.toString(), { headers: {
    "x-supra-auth-uid": identity.uid,
    "x-supra-session-channel": identity.sessionChannel,
    "x-supra-session-generation": String(identity.sessionGeneration),
  } });
}

async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const av = new Uint8Array(a);
  const bv = new Uint8Array(b);
  let diff = av.length ^ bv.length;
  for (let index = 0; index < Math.min(av.length, bv.length); index += 1) diff |= av[index] ^ bv[index];
  return diff === 0;
}

async function loadTestAuthorized(request: Request, env: Env): Promise<boolean> {
  if (env.APP_ENV !== "beta" || !env.LOAD_TEST_TOKEN) return false;
  const supplied = request.headers.get("x-load-test-token") || "";
  if (!supplied) return false;
  return constantTimeEqual(supplied, env.LOAD_TEST_TOKEN);
}

function publicUser(user: InternalUser): Record<string, unknown> {
  const {
    password_salt: _salt,
    password_hash: _hash,
    role_override: _override,
    session_generation: _legacyGeneration,
    session_started_at: _legacyStarted,
    web_session_generation: _webGeneration,
    web_session_device_id: _webDevice,
    web_session_started_at: _webStarted,
    android_session_generation: _androidGeneration,
    android_session_device_id: _androidDevice,
    android_session_started_at: _androidStarted,
    firebase_password_ready: _firebasePasswordReady,
    firebase_agent_ready: _firebaseAgentReady,
    ...safe
  } = user;
  return {
    ...safe,
    // D161 external capability contract is always a JSON boolean. Non-Picker
    // roles are effectively enabled because the Picker-only gate does not apply.
    shortage_reporting_enabled: user.role === "PICKER"
      ? Number(user.shortage_reporting_enabled ?? 0) === 1
      : true,
    shortage_reporting_revision: Number(user.shortage_reporting_revision || 0),
  };
}

async function parseUpstreamJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`firebase_upstream_invalid_json_http_${response.status}`);
  }
}

async function exchangeCustomToken(env: Env, customToken: string): Promise<{ id_token: string; refresh_token: string; expires_in: number }> {
  if (!env.FIREBASE_WEB_API_KEY) throw new Error("firebase_web_api_key_missing");
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    },
  );
  const payload = await parseUpstreamJson<FirebaseExchangeResponse>(response);
  if (!response.ok || !payload.idToken || !payload.refreshToken) {
    throw new Error(`firebase_custom_token_exchange_failed:${payload.error?.message || response.status}`);
  }
  return {
    id_token: payload.idToken,
    refresh_token: payload.refreshToken,
    expires_in: Math.max(60, Number(payload.expiresIn || 3600)),
  };
}

async function refreshSession(request: Request, env: Env): Promise<Response> {
  if (!env.FIREBASE_WEB_API_KEY) return json({ error: "FIREBASE_RUNTIME_NOT_CONFIGURED" }, 503);
  const body = (await request.json()) as { refresh_token?: string };
  const refreshToken = String(body.refresh_token || "").trim();
  if (!refreshToken) return json({ error: "REFRESH_TOKEN_REQUIRED" }, 400);

  const response = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(env.FIREBASE_WEB_API_KEY)}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  let payload: FirebaseRefreshResponse;
  try {
    payload = await parseUpstreamJson<FirebaseRefreshResponse>(response);
  } catch {
    return json({ error: "FIREBASE_REFRESH_UPSTREAM_INVALID_RESPONSE" }, 502);
  }
  if (!response.ok || !payload.id_token || !payload.refresh_token) {
    return json({ error: "FIREBASE_REFRESH_FAILED", message: payload.error?.message || `HTTP ${response.status}` }, 401);
  }

  let identity: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
  let user: InternalUser;
  let operatingWindow: AndroidOperatingWindowPayload | undefined;
  try {
    identity = await verifyFirebaseIdToken(payload.id_token, env.FIREBASE_PROJECT_ID);
    const resolved = await getUserByFirebaseUid(env, identity.uid);
    if (!resolved || resolved.status !== "ACTIVE") return json({ error: "USER_NOT_ACTIVE" }, 401);
    const sessionError = sessionAuthorityError(identity, resolved);
    if (sessionError) return json({ error: sessionError }, 401);
    if (identity.sessionChannel === "ANDROID") {
      // D149: shift closure gates business actions, not authentication/session
      // recovery. Returning the current state here avoids a second schedule request.
      operatingWindow = await androidOperatingWindow(env);
    }
    user = resolved;
  } catch {
    return json({ error: "INVALID_AUTH_TOKEN" }, 401);
  }

  let relayCustomToken: string | undefined;
  if (identity.sessionChannel === "ANDROID" && env.GOOGLE_RUNTIME_SA_JSON) {
    relayCustomToken = await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, identity.uid, {
      app_role: user.role,
      app_base_role: user.base_role,
      app_user_id: user.user_id,
      employee_code: user.employee_code || "",
      app_session_channel: "ANDROID",
      app_session_generation: identity.sessionGeneration,
      ...(user.base_role === "PICKER" ? {
        picker_shift_logout_at_ms: d173PickerShiftLogoutAtMs(user.android_session_started_at) ?? 0,
      } : {}),
    });
  }

  return json({
    id_token: payload.id_token,
    refresh_token: payload.refresh_token,
    expires_in: Math.max(60, Number(payload.expires_in || 3600)),
    ...(relayCustomToken ? { firebase_custom_token: relayCustomToken } : {}),
    ...(operatingWindow ? { operating_window: operatingWindow } : {}),
  });
}
async function login(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) return json({ error: "AUTH_RUNTIME_NOT_CONFIGURED" }, 503);
  const body = (await request.json()) as {
    username?: string;
    password?: string;
    client_type?: string;
    device_id?: string;
    force?: boolean;
  };
  const username = String(body.username || "").trim().toLowerCase();
  const password = String(body.password || "");
  const deviceId = String(body.device_id || "").trim().slice(0, 160);
  if (!/^[a-z0-9._-]{1,64}$/.test(username) || !password || !deviceId) {
    return json({ error: "INVALID_CREDENTIALS" }, 401);
  }

  const requested = String(body.client_type || "").trim().toUpperCase();
  if (requested === "AGENT_LITE") return json({ error: "LITE_AUTH_ENDPOINT_REQUIRED" }, 400);
  const channel: "WEB" | "ANDROID" = requested === "ANDROID" ? "ANDROID" : "WEB";
  let user = await getUserByUsername(env, username);
  if (!user || user.status !== "ACTIVE") return json({ error: "INVALID_CREDENTIALS" }, 401);
  if (user.role === "OBPP_COORDINATOR" || user.base_role === "OBPP_COORDINATOR") return json({error:"CLIENT_ROLE_NOT_ALLOWED"},403);

  if (channel === "WEB" && user.base_role === "PICKER") {
    return json({ error: "CLIENT_ROLE_NOT_ALLOWED", message: "Picker chỉ đăng nhập trên App/PDA." }, 403);
  }
  if (channel === "ANDROID" && (user.base_role === "ROOT" || user.base_role === "PICKPACK_ADMIN")) {
    return json({ error: "CLIENT_ROLE_NOT_ALLOWED", message: "Root/Quản trị Pick Pack hiện sử dụng Web hoặc Agent phù hợp. App/PDA hỗ trợ Picker, Reporter và Quản trị Invent ở chế độ xử lý báo hàng." }, 403);
  }
  // D149: an Android user may authenticate while replay/business operations are
  // asleep so a later shared overtime adjustment can reopen the same session.
  // Server mutation gates still enforce the effective operating state.
  const operatingWindow = channel === "ANDROID" ? await androidOperatingWindow(env) : undefined;

  let uid = "";
  if (isPrivilegedOneTimeUser(user)) {
    try {
      user = await retirePrivilegedStaticPassword(env, user);
      const verified = await verifyPrivilegedProof(env, user, password, true);
      if (!verified.valid) return json({ error: "INVALID_CREDENTIALS" }, 401);
      uid = await ensureFirebaseUid(env, user);
    } catch (error) {
      if (error instanceof PrivilegedAuthError) return privilegedAuthErrorResponse(error);
      return json({ error: "INVALID_CREDENTIALS" }, 401);
    }
  } else {
    try {
      user = await ensureFirebasePasswordReady(env, user);
    } catch (error) {
      const message = error instanceof Error ? error.message : "AUTH_MIGRATION_FAILED";
      const status = message === "PASSWORD_NOT_INITIALIZED" ? 503 : 502;
      return json({ error: message, message: "Không chuẩn bị được tài khoản Firebase." }, status);
    }

    uid = String(user.firebase_uid || "");
    const email = effectiveAuthEmail(firebaseUserSpec(user, uid));
    try {
      let credential;
      try {
        credential = await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY, email, password);
      } catch {
        const legacyValid = Boolean(
          user.password_hash &&
          user.password_salt &&
          await verifyPassword(password, user.password_salt, user.password_hash)
        );
        if (!legacyValid) return json({ error: "INVALID_CREDENTIALS" }, 401);
        await updateFirebaseIdentity(
          env.GOOGLE_RUNTIME_SA_JSON,
          env.FIREBASE_PROJECT_ID,
          firebaseUserSpec(user, uid),
          { password },
        );
        credential = await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY, email, password);
      }
      if (credential.localId !== uid) return json({ error: "INVALID_CREDENTIALS" }, 401);
    } catch {
      return json({ error: "INVALID_CREDENTIALS" }, 401);
    }
  }

  const activated = await activateInteractiveSession(env, user.user_id, channel, deviceId, Boolean(body.force));
  if ("conflict" in activated) {
    return json({
      error: "SESSION_ACTIVE_OTHER_DEVICE",
      channel,
      message: channel === "ANDROID"
        ? "Tài khoản đang đăng nhập trên App/PDA khác. Tiếp tục sẽ đăng xuất thiết bị App/PDA cũ."
        : "Tài khoản đang đăng nhập trên Web khác. Tiếp tục sẽ đăng xuất phiên Web cũ.",
    }, 409);
  }

  const customToken = await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, uid, {
    app_role: user.role,
    app_base_role: user.base_role,
    app_user_id: user.user_id,
    employee_code: user.employee_code || "",
    app_session_channel: channel,
    app_session_generation: activated.generation,
    ...(channel === "ANDROID" && user.base_role === "PICKER" ? {
      picker_shift_logout_at_ms: activated.pickerShiftLogoutAtMs ?? 0,
    } : {}),
  });
  try {
    const session = await exchangeCustomToken(env, customToken);
    await coreJson(env, "/auth/record-successful-login", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: user.user_id, channel }),
    });
    const relayCustomToken = channel === "ANDROID"
      ? await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, uid, {
          app_role: user.role,
          app_base_role: user.base_role,
          app_user_id: user.user_id,
          employee_code: user.employee_code || "",
          app_session_channel: "ANDROID",
          app_session_generation: activated.generation,
          ...(user.base_role === "PICKER" ? {
            picker_shift_logout_at_ms: activated.pickerShiftLogoutAtMs ?? 0,
          } : {}),
        })
      : undefined;
    return json({
      ...session,
      session_generation: activated.generation,
      session_channel: channel,
      ...(channel === "ANDROID" && user.base_role === "PICKER" ? {
        picker_shift_logout_at_ms: activated.pickerShiftLogoutAtMs ?? 0,
        picker_shift_server_now_ms: Date.now(),
      } : {}),
      ...(relayCustomToken ? { firebase_custom_token: relayCustomToken } : {}),
      ...(operatingWindow ? { operating_window: operatingWindow } : {}),
      user: publicUser(user),
    });
  } catch (error) {
    return json({ error: "FIREBASE_LOGIN_EXCHANGE_FAILED", message: error instanceof Error ? error.message : "Firebase login exchange failed" }, 502);
  }
}


/**
 * D172 separate Firebase session channel. Does NOT call activateInteractiveSession:
 * that existing flow owns the Web/Android generation and would kick live PDAs.
 * Same registered InventoryCore user authority, separate OBPP-only generation.
 */
async function handleObppApp(request:Request,env:Env,ctx:ExecutionContext):Promise<Response>{
  const url=new URL(request.url);
  const path=url.pathname;
  if(!path.startsWith("/api/obpp1291/"))return json({error:"NOT_FOUND"},404);
  if(!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY)
    return json({error:"OBPP_RUNTIME_NOT_READY"},503);
  if(path==="/api/obpp1291/status"&&request.method==="GET"){
    let sheet="DEGRADED";
    try{if(await checkObppSheetSchema(env))sheet="SCOPED_CONNECTED";}catch{/* Sheet is an optional mirror. */}
    return json({status:"READY",service:"OBPP1291",sheet});
  }
  if(path==="/api/obpp1291/session/login"&&request.method==="POST"){
    // D172 E010: use precisely the existing Inventory credential authority,
    // but never activate or replace WEB, ANDROID or AGENT sessions.
    // Report bounded, non-sensitive failure stages, not passwords or user IDs.
    let stage="ACCOUNT_LOOKUP";
    try {
      const body=await request.json().catch(()=>({})) as Record<string,unknown>;
      const username=String(body.username||"").trim().toLowerCase();
      const password=String(body.password||"");
      if(!/^[a-z0-9._-]{1,64}$/.test(username)||!password)return json({error:"INVALID_CREDENTIALS"},401);
      let user=await getUserByUsername(env,username);
      if(!user || user.status!=="ACTIVE")return json({error:"INVALID_CREDENTIALS"},401);
      if(!["ADMIN","PICKPACK_ADMIN","ROOT","OBPP_COORDINATOR"].includes(user.role) ||
         !["ADMIN","PICKPACK_ADMIN","ROOT","OBPP_COORDINATOR"].includes(user.base_role))
        return json({error:"OBPP_ROLE_REQUIRED"},403);

      stage="SHARED_FIREBASE_CREDENTIAL";
      let uid="";
      if(isPrivilegedOneTimeUser(user)){
        // Existing root/admin/tamnv2/vps OTP policy is authoritative.
        // The OBPP app must request a current code through the existing flow.
        try {
          user=await retirePrivilegedStaticPassword(env,user);
          const proof=await verifyPrivilegedProof(env,user,password,true);
          if(!proof.valid)return json({error:"INVALID_CREDENTIALS"},401);
          uid=await ensureFirebaseUid(env,user);
        } catch(error) {
          if(error instanceof PrivilegedAuthError)return privilegedAuthErrorResponse(error);
          throw error;
        }
      }else{
        // Same readiness/migration path as Inventory Web login; a Firebase
        // account with no registered InventoryCore user is still denied above.
        user=await ensureFirebasePasswordReady(env,user);
        uid=String(user.firebase_uid||"");
        if(!uid)return json({error:"FIREBASE_IDENTITY_NOT_READY"},503);
        const email=effectiveAuthEmail(firebaseUserSpec(user,uid));
        try {
          let credential;
          try { credential=await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY!,email,password); }
          catch {
            const legacyValid=Boolean(user.password_hash && user.password_salt &&
              await verifyPassword(password,user.password_salt,user.password_hash));
            if(!legacyValid)return json({error:"INVALID_CREDENTIALS"},401);
            await updateFirebaseIdentity(env.GOOGLE_RUNTIME_SA_JSON!,env.FIREBASE_PROJECT_ID,
              firebaseUserSpec(user,uid),{password});
            credential=await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY!,email,password);
          }
          if(credential.localId!==uid)return json({error:"INVALID_CREDENTIALS"},401);
        } catch { return json({error:"INVALID_CREDENTIALS"},401); }
      }
      // E026: Firebase is the credential authority; OBPP independently owns its
      // device-bound session. Only the SHA-256 hash is retained in InventoryCore.
      // Unlike Firebase ID tokens, this session has no clock expiry; it is
      // revoked by logout, next login, account suspension or password change.
      stage="OBPP_SESSION_ACTIVATION";
      const raw=crypto.getRandomValues(new Uint8Array(32));
      const opaque="obpp1_"+Array.from(raw,b=>b.toString(16).padStart(2,"0")).join("");
      const hashBytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(opaque));
      const session_hash=Array.from(new Uint8Array(hashBytes),b=>b.toString(16).padStart(2,"0")).join("");
      const activated=await coreJson<{session_generation:number}>(env,"/obpp1291/session/activate",{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({uid,session_hash})
      });
      if(!Number.isSafeInteger(Number(activated.session_generation)) ||
         Number(activated.session_generation)<1)
        throw Error("invalid_obpp_session_generation");
      return json({session_token:opaque,role:user.role,display_name:user.display_name,
        cache_owner:user.user_id,session_channel:"OBPP1291",expires_in:null});
    } catch {
      // Deliberately no username, Firebase UID, supplied proof or token in logs.
      console.error("d172_obpp_login_failed_stage",stage);
      const failure=stage==="ACCOUNT_LOOKUP"?"OBPP_ACCOUNT_LOOKUP_UNAVAILABLE":
        stage==="SHARED_FIREBASE_CREDENTIAL"?"OBPP_SHARED_FIREBASE_UNAVAILABLE":
        stage==="OBPP_SESSION_ACTIVATION"?"OBPP_SESSION_ACTIVATION_UNAVAILABLE":
        "OBPP_FIREBASE_TOKEN_UNAVAILABLE";
      return json({error:failure,message:"Không thể hoàn tất đăng nhập OB × PP. Vui lòng báo mã lỗi cho quản trị."},503);
    }
  }
  const token=readBearerToken(request);
  if(!token)return json({error:"AUTH_REQUIRED"},401);
  let sessionUid="",issuedAtMs=0;
  if(/^obpp1_[a-f0-9]{64}$/.test(token)){
    const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token));
    const session_hash=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
    const checked=await coreJson<{valid:boolean;uid?:string;issued_at_ms?:number}>(
      env,"/obpp1291/session/check-opaque",{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({session_hash})
      });
    if(!checked.valid||!checked.uid)return json({error:"OBPP_SESSION_REPLACED"},401);
    sessionUid=checked.uid;issuedAtMs=Number(checked.issued_at_ms||0);
  }else{
    // Old v5 JWT sessions remain valid until their natural expiry or next login.
    let identity:Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
    try{identity=await verifyFirebaseIdToken(token,env.FIREBASE_PROJECT_ID);}catch{return json({error:"INVALID_AUTH_TOKEN"},401);}
    if(!identity.obppChannel||!identity.sessionGeneration)return json({error:"OBPP_SESSION_REQUIRED"},401);
    const valid=await coreJson<{valid:boolean}>(env,"/obpp1291/session/check",{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({uid:identity.uid,generation:identity.sessionGeneration})
    });
    if(!valid.valid)return json({error:"OBPP_SESSION_REPLACED"},401);
    sessionUid=identity.uid;issuedAtMs=identity.issuedAt*1000;
  }
  const user=await getUserByFirebaseUid(env,sessionUid);
  if(!user||user.status!=="ACTIVE"||!["ADMIN","PICKPACK_ADMIN","ROOT","OBPP_COORDINATOR"].includes(user.role) ||
      !["ADMIN","PICKPACK_ADMIN","ROOT","OBPP_COORDINATOR"].includes(user.base_role))return json({error:"FORBIDDEN"},403);
  if(user.password_changed_at && Date.parse(user.password_changed_at)>issuedAtMs)
    return json({error:"OBPP_SESSION_REVOKED"},401);
  if(path==="/api/obpp1291/session/status"&&request.method==="GET")
    return json({active:true,session_channel:"OBPP1291",cache_owner:user.user_id});
  if(path==="/api/obpp1291/session/logout"&&request.method==="POST"){
    await coreJson(env,"/obpp1291/session/activate",{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({uid:sessionUid})
    });
    return json({logged_out:true});
  }
  if(path==="/api/obpp1291/logs/upload" && request.method==="POST"){
    let body:Record<string,unknown>={};
    try{
      const raw=await request.text();
      if(raw.length>48000)return json({error:"LOG_TOO_LARGE"},413);
      body=JSON.parse(raw) as Record<string,unknown>;
    }catch{return json({error:"INVALID_LOG"},400);}
    if(body.source!=="OBPP1291"||!Array.isArray(body.events)||body.events.length>250)
      return json({error:"INVALID_OBPP_LOG"},400);
    try{
      const result=await uploadRuntimeLog(env,{
        user_id:user.user_id,employee_code:user.employee_code,
        display_name:user.display_name,role:"OBPP1291"
      },{
        source:"ANDROID",severity:"INFO",
        reason:body.manual===true?"manual_obpp1291":"scheduled_obpp1291",
        generated_at:String(body.generated_at||new Date().toISOString()),
        bundle_id:String(body.bundle_id||""),
        device:{device_id:"obpp1291-"+String(body.device_id||"device").slice(0,40),
          project:"OBPP1291",package:"cd.cc.supra.obpp1291",
          manufacturer:String((body.device as Record<string,unknown>|undefined)?.manufacturer||"").slice(0,30),
          model:String((body.device as Record<string,unknown>|undefined)?.model||"").slice(0,50),
          sdk_int:Number((body.device as Record<string,unknown>|undefined)?.sdk_int||0)},
        payload:{project:"OBPP1291",version:String(body.version||"").slice(0,30),
          metrics:body.metrics||{},events:body.events}
      });
      return json({drive_synced:result.archive_status==="DRIVE_SYNCED",
        archive_status:result.archive_status||"DEFERRED"});
    }catch{return json({error:"OBPP_LOG_UPLOAD_UNAVAILABLE"},503);}
  }
  if(path==="/api/obpp1291/sync"&&request.method==="POST"){
    const throttle=await coreJson<{allowed:boolean;retry_after_seconds:number}>(env,"/obpp1291/sync/throttle",{method:"POST",headers:{"content-type":"application/json","x-obpp-user-id":user.user_id,"x-obpp-user-role":user.role},body:"{}"});
    if(!throttle.allowed)return json({error:"SYNC_COOLDOWN",retry_after_seconds:throttle.retry_after_seconds},429);
    // Durable request was committed by the throttle transaction. The PDA has
    // a 12-second read timeout; never wait for a full Google repair here.
    ctx.waitUntil(recoverObppSheetMirror(env).catch(()=>console.error("d172_obpp_manual_recovery_failed")));
    return json({status:"RETRY_QUEUED"},202);
  }
  const internalPath=path.replace(/^\/api\/obpp1291/,"/obpp1291")+url.search;
  const headers=new Headers({"x-obpp-user-id":user.user_id,"x-obpp-user-role":user.role,
    "x-obpp-user-name":String(user.display_name||user.employee_code||"").slice(0,120)});
  if(request.method!=="GET")headers.set("content-type","application/json");
  const body=request.method==="GET"?undefined:await request.text();
  const bodyCap=path==="/api/obpp1291/records/bulk-delete"?16384:4096;
  if(body!==undefined && body.length>bodyCap)return json({error:"OBPP_BODY_TOO_LARGE"},413);
  const result=await coreStub(env).fetch("https://inventory-core.internal"+internalPath,{
    method:request.method,headers,...(body!==undefined?{body}:{})
  });
  if(result.ok && request.method!=="GET")ctx.waitUntil(drainObppSheets(env).catch(()=>({processed:0,remaining:1})));
  // Read-only list retrieval never generates Google Sheets traffic.
  return result;
}

async function setRootEffectiveRole(request: Request, env: Env): Promise<Response> {
  const actor = await requireUser(request, env);
  if (actor.base_role !== "ROOT") return json({ error: "FORBIDDEN" }, 403);
  let body: { role?: string } = {};
  try { body = (await request.json()) as { role?: string }; } catch { body = {}; }
  const role = String(body.role || "").trim().toUpperCase() as AppRole;
  if (!["ROOT", "ADMIN", "PICKPACK_ADMIN", "REPORTER", "PICKER"].includes(role)) return json({ error: "INVALID_ROLE" }, 400);

  const result = await coreJson<{ user: InternalUser | null }>(env, "/auth/root-role-override", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: actor.user_id, role }),
  });
  if (!result.user) return json({ error: "ROOT_ROLE_UPDATE_FAILED" }, 502);

  try {
    await coreStub(env).fetch("https://inventory-core.internal/realtime/close-user", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: actor.user_id, reason: "role-changed" }),
    });
  } catch {
    // HTTP authorization already uses the new effective role; realtime reconnect will refresh role projection.
  }

  return json({ user: publicUser(result.user) });
}

async function changePassword(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) return json({ error: "AUTH_RUNTIME_NOT_CONFIGURED" }, 503);
  let user = await requireUser(request, env);
  if (isPrivilegedOneTimeUser(user)) {
    return json({
      error: "ONE_TIME_AUTH_ACCOUNT",
      message: "Tài khoản này sử dụng mật khẩu một lần hoặc mật khẩu khẩn cấp và không có mật khẩu cố định.",
    }, 409);
  }
  user = await ensureFirebasePasswordReady(env, user);
  const body = (await request.json()) as { current_password?: string; new_password?: string };
  const current = String(body.current_password || "");
  const nextPassword = String(body.new_password || "");
  const uid = String(user.firebase_uid || "");
  const email = effectiveAuthEmail(firebaseUserSpec(user, uid));
  try {
    const currentSession = await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY, email, current);
    if (currentSession.localId !== uid) return json({ error: "CURRENT_PASSWORD_INVALID" }, 400);
  } catch {
    return json({ error: "CURRENT_PASSWORD_INVALID" }, 400);
  }
  if (nextPassword.length < 8 || nextPassword.length > 128) return json({ error: "INVALID_PASSWORD" }, 400);
  await updateFirebaseIdentity(
    env.GOOGLE_RUNTIME_SA_JSON,
    env.FIREBASE_PROJECT_ID,
    firebaseUserSpec(user, uid),
    { password: nextPassword },
  );
  await savePassword(env, user.user_id, nextPassword);
  await coreJson(env, "/auth/firebase-password-ready", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: user.user_id, firebase_uid: uid }),
  });
  if (user.base_role === "ADMIN") {
    await coreJson(env, "/auth/firebase-agent-ready", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: user.user_id }),
    });
  }
  return json({ status: "password_changed", reauth_required: true });
}

async function updateMyAuthEmail(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_RUNTIME_SA_JSON) return json({ error: "AUTH_RUNTIME_NOT_CONFIGURED" }, 503);
  let user = await requireUser(request, env);
  if (!["ROOT", "ADMIN"].includes(user.base_role)) return json({ error: "FORBIDDEN" }, 403);
  const body = (await request.json()) as { email?: string };
  let email = "";
  try { email = normalizeAuthEmail(body.email); } catch { return json({ error: "EMAIL_INVALID" }, 400); }
  if (!email) return json({ error: "EMAIL_REQUIRED" }, 400);
  // Recovery email is business metadata only. Firebase password sign-in keeps
  // the deterministic username-derived identifier so Agent can stay Worker-independent.
  const saved = await coreJson<{ user: InternalUser | null }>(env, "/auth/set-email", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: user.user_id, auth_email: email }),
  });
  return json({ status: "email_saved", user: saved.user ? publicUser(saved.user) : publicUser({ ...user, auth_email: email }) });
}

async function requestPasswordReset(request: Request, env: Env): Promise<Response> {
  let body: { username?: string; email?: string } = {};
  try { body = (await request.json()) as { username?: string; email?: string }; } catch { body = {}; }
  const username = String(body.username || "").trim().toLowerCase();
  let recoveryEmail = "";
  try { recoveryEmail = normalizeAuthEmail(body.email); } catch { recoveryEmail = ""; }

  const accepted = () => json({
    status: "accepted",
    message: "Nếu thông tin tài khoản và email khớp, hệ thống đã gửi liên kết đặt lại mật khẩu.",
  }, 202);

  if (!/^[a-z0-9._-]{1,64}$/.test(username) || !recoveryEmail) return accepted();

  let tokenHash = "";
  try {
    let user = await getUserByUsername(env, username);
    if (
      !user ||
      user.status !== "ACTIVE" ||
      !["ROOT", "ADMIN"].includes(user.base_role) ||
      !user.auth_email ||
      normalizeAuthEmail(user.auth_email) !== recoveryEmail
    ) return accepted();

    if (isPrivilegedOneTimeUser(user)) return accepted();
    user = await ensureFirebasePasswordReady(env, user);
    const token = randomState() + randomState();
    tokenHash = await hashRecoveryToken(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
    const stored = await coreStub(env).fetch("https://inventory-core.internal/auth/password-recovery/store", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token_hash: tokenHash,
        user_id: user.user_id,
        created_at: now.toISOString(),
        expires_at: expiresAt,
      }),
    });
    if (!stored.ok) return accepted();

    const origin = new URL(request.url).origin;
    const link = origin + "/?password-reset=" + encodeURIComponent(token);
    await sendProjectEmail(
      env,
      recoveryEmail,
      "Đặt lại mật khẩu SUPRA Inventory",
      [
        "Bạn vừa yêu cầu đặt lại mật khẩu SUPRA Inventory.",
        "",
        "Mở liên kết sau để đặt mật khẩu mới:",
        link,
        "",
        "Liên kết có hiệu lực trong 15 phút và chỉ dùng một lần.",
        "Nếu bạn không yêu cầu thao tác này, hãy bỏ qua email.",
      ].join("\r\n"),
    );
  } catch {
    if (tokenHash) {
      await coreStub(env).fetch("https://inventory-core.internal/auth/password-recovery/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token_hash: tokenHash }),
      }).catch(() => undefined);
    }
  }
  return accepted();
}

async function confirmPasswordReset(request: Request, env: Env): Promise<Response> {
  if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) {
    return json({ error: "AUTH_RUNTIME_NOT_CONFIGURED" }, 503);
  }
  let body: { token?: string; new_password?: string } = {};
  try { body = (await request.json()) as { token?: string; new_password?: string }; } catch { body = {}; }
  const token = String(body.token || "").trim();
  const nextPassword = String(body.new_password || "");
  if (!/^[a-f0-9]{128}$/i.test(token) || nextPassword.length < 8 || nextPassword.length > 128) {
    return json({ error: "RECOVERY_TOKEN_OR_PASSWORD_INVALID", message: "Liên kết hoặc mật khẩu mới không hợp lệ." }, 400);
  }

  const tokenHash = await hashRecoveryToken(token);
  const verifyResponse = await coreStub(env).fetch("https://inventory-core.internal/auth/password-recovery/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token_hash: tokenHash }),
  });
  const verified = (await verifyResponse.json()) as { status?: string; user_id?: string; error?: string };
  if (!verifyResponse.ok || verified.status !== "valid" || !verified.user_id) {
    return json({ error: verified.error || "RECOVERY_TOKEN_INVALID", message: "Liên kết đặt lại mật khẩu không còn hợp lệ." }, 400);
  }

  let user = await getUserById(env, verified.user_id);
  if (!user || user.status !== "ACTIVE" || !["ROOT", "ADMIN"].includes(user.base_role)) {
    return json({ error: "RECOVERY_USER_INVALID" }, 400);
  }
  if (isPrivilegedOneTimeUser(user)) {
    return json({ error: "ONE_TIME_AUTH_ACCOUNT", message: "Tài khoản này không sử dụng mật khẩu cố định." }, 409);
  }
  user = await ensureFirebasePasswordReady(env, user);
  const uid = String(user.firebase_uid || "");
  await updateFirebaseIdentity(
    env.GOOGLE_RUNTIME_SA_JSON,
    env.FIREBASE_PROJECT_ID,
    firebaseUserSpec(user, uid),
    { password: nextPassword },
  );
  await savePassword(env, user.user_id, nextPassword);
  await coreJson(env, "/auth/firebase-password-ready", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user_id: user.user_id, firebase_uid: uid }),
  });
  if (user.base_role === "ADMIN") {
    await coreJson(env, "/auth/firebase-agent-ready", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: user.user_id }),
    });
  }
  await coreStub(env).fetch("https://inventory-core.internal/auth/password-recovery/consume", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token_hash: tokenHash }),
  });
  return json({ status: "password_reset", message: "Đã đặt lại mật khẩu. Hãy đăng nhập lại." });
}

async function logoutInteractiveSession(request: Request, env: Env): Promise<Response> {
  const token = readBearerToken(request);
  if (!token) return json({ status: "ended" });
  let identity: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;
  try { identity = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID); }
  catch { return json({ status: "ended" }); }
  if (identity.sessionChannel !== "WEB" && identity.sessionChannel !== "ANDROID") return json({ status: "ended" });
  const user = await getUserByFirebaseUid(env, identity.uid);
  if (!user) return json({ status: "ended" });
  let body: { device_id?: string } = {};
  try { body = (await request.json()) as { device_id?: string }; } catch { body = {}; }
  const deviceId = String(body.device_id || "").trim().slice(0, 160);
  if (deviceId && identity.sessionGeneration > 0) {
    await coreStub(env).fetch("https://inventory-core.internal/auth/end-session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_id: user.user_id,
        channel: identity.sessionChannel,
        generation: identity.sessionGeneration,
        device_id: deviceId,
      }),
    });
    await closeUserRealtime(env, user.user_id, identity.sessionChannel);
    if (identity.sessionChannel === "ANDROID" && user.base_role === "PICKER") {
      await refreshPickerProjectionBestEffort(env, "LOGOUT", [{ user_id: user.user_id, session_generation: identity.sessionGeneration }]);
    }
  }
  return json({ status: "ended" });
}

async function startGoogleOAuth(env: Env): Promise<Response> {
  if (!oauthBindingsReady(env)) return json({ error: "oauth_not_configured" }, 503);
  const state = randomState();
  const params = new URLSearchParams({
    client_id: env.GOOGLE_DRIVE_OAUTH_CLIENT_ID!, redirect_uri: env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI!, response_type: "code",
    scope: DRIVE_SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      "set-cookie": `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/oauth/google; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
      "cache-control": "no-store", "referrer-policy": "no-referrer",
    },
  });
}

async function googleOAuthCallback(request: Request, env: Env): Promise<Response> {
  if (!oauthBindingsReady(env)) return json({ error: "oauth_not_configured" }, 503);
  const url = new URL(request.url);
  const oauthError = url.searchParams.get("error");
  if (oauthError) return html(`<h1>OAuth cancelled/failed</h1><p>${escapeHtml(oauthError)}</p>`, 400);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = readCookie(request, OAUTH_STATE_COOKIE);
  if (!code || !state || !expectedState || state !== expectedState) return html("<h1>OAuth state validation failed</h1>", 400);
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_DRIVE_OAUTH_CLIENT_ID!, client_secret: env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET!, redirect_uri: env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI!, grant_type: "authorization_code" }),
  });
  const tokenPayload = (await tokenResponse.json()) as { refresh_token?: string; error?: string; error_description?: string };
  if (!tokenResponse.ok) return html(`<h1>Token exchange failed</h1><p>${escapeHtml(tokenPayload.error_description || tokenPayload.error || "token_exchange_failed")}</p>`, 502);
  if (!tokenPayload.refresh_token) return html("<h1>No refresh token returned</h1>", 502);
  return html(
    `<!doctype html><html><head><meta charset="utf-8"><title>SUPRA Inventory OAuth</title></head><body style="font-family:system-ui;max-width:900px;margin:40px auto;padding:0 20px"><h1>Google Drive OAuth thành công</h1><p>Copy giá trị dưới đây vào Cloudflare Worker secret <code>GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN</code>. Không gửi token qua chat/email/GitHub.</p><textarea readonly style="width:100%;height:160px">${escapeHtml(tokenPayload.refresh_token)}</textarea></body></html>`,
    200,
    { "set-cookie": `${OAUTH_STATE_COOKIE}=; Path=/api/oauth/google; Max-Age=0; HttpOnly; Secure; SameSite=Lax` },
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      const pickfaceSku = await handlePickfaceSkuApi(request, env);
      if (pickfaceSku) return pickfaceSku;
      const publicInfoPage = handlePublicInfoPage(request, env.APP_ENV);
      if (publicInfoPage) return publicInfoPage;

      const d119Internal = await handleD119Internal(request, env);
      if (d119Internal) return d119Internal;

      if (request.method === "GET" && url.pathname === "/health/routine") {
        const bindingPresence = Object.fromEntries(REQUIRED_RUNTIME_BINDINGS.map(name => [name, Boolean(env[name])]));
        const missing = REQUIRED_RUNTIME_BINDINGS.filter(name => !env[name]);
        const core = await checkCore(env, "/health/routine");
        const healthy = missing.length === 0 && core.ok;
        // Routine monitoring never provisions a folder or migrates credentials.
        // Deployment readiness retains its original /health contract below.
        return json({ status: healthy ? "ok" : "degraded", service: env.PROJECT_KEY || "supra-inventory",
          environment: env.APP_ENV || "unknown", source_commit: env.SOURCE_COMMIT || "",
          required_bindings: bindingPresence, storage: core, missing_bindings: missing,
          timestamp: new Date().toISOString() }, healthy ? 200 : 503);
      }
      if (request.method === "GET" && url.pathname === "/health") {
        const bindingPresence = Object.fromEntries(REQUIRED_RUNTIME_BINDINGS.map((name) => [name, Boolean(env[name])]));
        const missing = REQUIRED_RUNTIME_BINDINGS.filter((name) => !env[name]);
        const core = await checkCore(env);
        const launcherFolder = await coreJson<{
          folder_id?: string; last_error?: string; updated_at?: string;
        }>(env, "/runtime-logs/launcher-folder").catch(() => ({folder_id:"",last_error:"",updated_at:""}));
        let agentAuthMigration = { migrated: 0, failed: 0, remaining: 0, agent_migrated: 0, agent_failed: 0, agent_remaining: 0 };
        if (core.ok && env.GOOGLE_RUNTIME_SA_JSON) {
          try {
            agentAuthMigration = await migrateActiveAdminFirebaseCredentials(env);
          } catch {
            agentAuthMigration = { migrated: 0, failed: 1, remaining: 1, agent_migrated: 0, agent_failed: 1, agent_remaining: 1 };
          }
        }
        const healthy = missing.length === 0 && core.ok &&
          agentAuthMigration.failed === 0 && agentAuthMigration.remaining === 0 &&
          agentAuthMigration.agent_failed === 0 && agentAuthMigration.agent_remaining === 0;
        return json({
          status: healthy ? "ok" : "degraded", service: env.PROJECT_KEY || "supra-inventory", environment: env.APP_ENV || "unknown",
          source_commit: env.SOURCE_COMMIT || "",
          required_bindings: bindingPresence, oauth_refresh_token_configured: Boolean(env.GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN),
          root_bootstrap_secret_configured: Boolean(env.ROOT_BOOTSTRAP_PASSWORD), logs_folder_configured: Boolean(env.LOGS_FOLDER_ID),
          pda_registry_configured: Boolean(env.PDA_REGISTRY_SHEET_ID && env.GOOGLE_RUNTIME_SA_JSON),
          launcher_archive: {
            worker_owned_folder_ready: Boolean(launcherFolder.folder_id),
            last_setup_error: String(launcherFolder.last_error || "").slice(0, 80),
            updated_at: launcherFolder.updated_at || null,
          },
          storage: core, agent_auth_migration: agentAuthMigration, missing_bindings: missing, timestamp: new Date().toISOString(),
        }, healthy ? 200 : 503);
      }

      // D173: short-lived signed service-to-service read, limited to aggregate query IDs.
      // Never trust a caller-supplied Core path or allow a production mutation.
      if (url.pathname === D173_SQL_AUDIT_PATH) {
        if (env.APP_ENV !== "beta") return json({ error: "D173_BETA_ONLY" }, 404);
        if (!(await verifyD173SqlAuditSignature(request, env.D166_CF_READ_TOKEN)))
          return json({ error: "D173_SQL_AUDIT_FORBIDDEN" }, 403);
        if (url.searchParams.get("mode") === "DAILY_EVIDENCE") {
          // Existing short-lived owner-HMAC only; day is bounded and never used
          // as a caller-selected Core path. Read-only, once per daily report.
          const day = String(url.searchParams.get("day") || "");
          const noon = new Date(day + "T12:00:00Z");
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(noon.getTime()) ||
              noon.toISOString().slice(0,10) !== day)
            return json({error:"INVALID_DIAGNOSTIC_DAY"},400);
          const startMs = Date.parse(day + "T22:00:00Z") - 86_400_000;
          const endMs = startMs + 86_400_000;
          if (startMs < Date.now() - 35 * 86_400_000 || endMs > Date.now() + 60_000)
            return json({error:"DIAGNOSTIC_DAY_OUT_OF_RANGE"},400);
          const start = new Date(startMs).toISOString();
          const end = new Date(endMs).toISOString();
          const params = new URLSearchParams({start,end});
          const [sql, receipts, agent] = await Promise.allSettled([
            coreStub(env).fetch("https://inventory-core.internal/diagnostics/d173/daily-attribution?" + params)
              .then(async r => { if (!r.ok) throw new Error("CORE_SQL_UNAVAILABLE"); return r.json(); }),
            coreStub(env).fetch("https://inventory-core.internal/runtime-logs/d173-daily-coverage?" + params)
              .then(async r => { if (!r.ok) throw new Error("CORE_LOG_RECEIPTS_UNAVAILABLE"); return r.json(); }),
            collectD173AgentDriveEvidence(env,day,start,end),
          ]);
          const value = (item: PromiseSettledResult<unknown>) =>
            item.status === "fulfilled" ? item.value : {status:"UNAVAILABLE"};
          return json({
            schema:"D173_DAILY_DIAGNOSTIC_V1",
            status:sql.status === "fulfilled" && receipts.status === "fulfilled" &&
              agent.status === "fulfilled" ? "COLLECTED_PARTIAL_FLEET" : "PARTIAL",
            day_vn:day, start_utc:start, end_utc:end,
            production_source_commit:env.SOURCE_COMMIT || "UNVERIFIED",
            do_sql:value(sql), web_android_receipts:value(receipts),
            agent_drive:value(agent),
            attribution_scope:"INVENTORY_DO_INTERNAL_AND_SCOPED_DRIVE__PROVIDER_BILLING_SEPARATE",
            complete_fleet:false, captured_at:new Date().toISOString(),
          });
        }
        if (url.searchParams.get("mode") === "LOG_ARCHIVE") {
          // Same short-lived HMAC trust as the existing GitHub read-only SQL
          // collector. Returns only aggregate classifications, never payloads,
          // row identifiers or OAuth secrets. No changes to public auth paths.
          return json(await listRuntimeLogs(env, "DIAGNOSTICS", 1));
        }
        const diagnostic = await coreStub(env).fetch("https://inventory-core.internal/diagnostics/d167/usage");
        if (!diagnostic.ok) return json({ error: "D173_SQL_AUDIT_CORE_UNAVAILABLE" }, 503);
        return new Response(diagnostic.body, { status: 200, headers: {
          "content-type": "application/json;charset=utf-8",
          "cache-control": "no-store", "x-content-type-options": "nosniff",
        }});
      }

      if (request.method === "POST" && url.pathname === "/api/internal/d161/hr-drive-watch") {
        return handleHrDriveWatchNotification(request, env);
      }

      if (request.method === "GET" && url.pathname === "/downloads/pda/latest") {
        return redirectLatestPdaApk();
      }
      if (request.method === "GET" && url.pathname === "/downloads/pda/public") {
        return redirectPublicPdaApk();
      }
      if (request.method === "GET" && url.pathname === "/downloads/pda/latest.sha256") {
        return redirectLatestPdaChecksum();
      }
      if (request.method === "GET" && url.pathname === "/downloads/pda/manifest") {
        try {
          const release = await latestPdaAppRelease();
          return json({
            channel: "beta",
            tag: release.tag,
            version_code: Number(release.tag.replace("beta-vc", "")),
            // D166 Owner approved a mandatory ALL-PDA Beta vc104 rollout.
            // Arm the floor only AFTER vc104 is signed and on the public release channel.
            // The optional Beta environment override can lower the floor during recovery.
            minimum_version_code: Number(release.tag.replace("beta-vc", "")) >= 104
              ? Math.min(
                  Number(release.tag.replace("beta-vc", "")),
                  Math.max(0, Math.trunc(Number(env.PDA_MIN_VERSION_CODE_BETA || "104") || 0)),
                )
              : 0,
            name: release.name,
            published_at: release.published_at,
            source: release.source,
            size_bytes: release.size_bytes,
            digest: release.digest,
            apk_path: release.stable_download_path,
            checksum_path: "/downloads/pda/latest.sha256",
            release_notes: release.release_notes,
          });
        } catch (error) {
          return json({ error: "PDA_RELEASE_CHANNEL_UNAVAILABLE", message: error instanceof Error ? error.message : "release_channel_unavailable" }, 503);
        }
      }
      if (request.method === "GET" && url.pathname === "/downloads/agent/latest") {
        return redirectLatestAgentExe();
      }
      if (request.method === "GET" && url.pathname === "/downloads/agent/latest.sha256") {
        return redirectLatestAgentChecksum();
      }
      if (request.method === "GET" && url.pathname === "/downloads/agent/manifest") {
        try {
          const release = await latestAgentAppRelease();
          return json({
            channel: "beta",
            tag: release.tag,
            build: Number(release.tag.replace("relay-agent-v", "")),
            name: release.name,
            published_at: release.published_at,
            source: release.source,
            size_bytes: release.size_bytes,
            digest: release.digest,
            exe_path: release.stable_download_path,
            checksum_path: "/downloads/agent/latest.sha256",
            release_notes: release.release_notes,
          });
        } catch (error) {
          return json({ error: "AGENT_RELEASE_CHANNEL_UNAVAILABLE", message: error instanceof Error ? error.message : "release_channel_unavailable" }, 503);
        }
      }
      if (request.method === "GET" && url.pathname === "/downloads/agent/browser/latest") {
        return redirectLatestAgentBrowserBundle();
      }
      if (request.method === "GET" && url.pathname === "/downloads/agent/browser/latest.sha256") {
        return redirectLatestAgentBrowserChecksum();
      }
      if (request.method === "GET" && url.pathname === "/downloads/agent/browser/manifest") {
        try {
          const release = await latestAgentBrowserBundle();
          return json({
            channel: "beta",
            version: release.version,
            host_build: release.host_build,
            host_arch: release.host_arch,
            asset_name: release.asset_name,
            size_bytes: release.size_bytes,
            sha256: release.sha256,
            bundle_path: "/downloads/agent/browser/latest",
            checksum_path: "/downloads/agent/browser/latest.sha256",
          });
        } catch (error) {
          return json({ error: "AGENT_BROWSER_CHANNEL_UNAVAILABLE", message: error instanceof Error ? error.message : "browser_channel_unavailable" }, 503);
        }
      }

      if (request.method === "GET" && url.pathname === "/downloads/launcher/latest") {
        return redirectLatestLauncherApk();
      }
      if (request.method === "GET" && url.pathname === "/downloads/launcher/latest.sha256") {
        return redirectLatestLauncherChecksum();
      }
      if (request.method === "GET" && /^\/downloads\/launcher\/releases\/\d+\.\d+\.\d+$/.test(url.pathname)) {
        const version = url.pathname.substring("/downloads/launcher/releases/".length);
        return new Response(null, { status: 302, headers: {
          "location": `https://github.com/tamnv2/supra-pda-launcher/releases/download/v${version}/SUPRA-PDA-Launcher-v${version}.apk`,
          "cache-control": "public, max-age=300",
        } });
      }
      if (request.method === "GET" && url.pathname === "/downloads/launcher/manifest") {
        try {
          const release = await latestLauncherRelease();
          const resolved = await resolveLauncherManifest(env, url.searchParams.get("device_key"), release);
          return json(resolved);
        } catch (error) {
          return json({ error: "LAUNCHER_RELEASE_CHANNEL_UNAVAILABLE", message: error instanceof Error ? error.message : "release_channel_unavailable" }, 503);
        }
      }
      if (url.pathname === "/api/admin/launcher/update-policies" && request.method === "GET") {
        await requireUser(request, env, ["ROOT", "ADMIN"]);
        return json(await loadLauncherUpdateConfig(env));
      }
      if (url.pathname === "/api/admin/launcher/update-policies/emergency-downgrade" && request.method === "POST") {
        const user = await requireUser(request, env, ["ROOT", "ADMIN"]);
        const raw = await request.json().catch(() => null) as { expected_revision?: unknown; disable_all?: unknown } | null;
        const revision = Number(raw?.expected_revision);
        if (!raw || !Number.isSafeInteger(revision) || revision < 0) return json({ error: "INVALID_EXPECTED_REVISION" }, 400);
        const current = await loadLauncherUpdateConfig(env);
        if (Number(current.revision) !== revision) return json({ error: "UPDATE_REVISION_CONFLICT" }, 409);
        let rules: ReturnType<typeof validateLauncherRules>;
        try {
          rules = validateLauncherRules(current.rules.map(rule => ({
            ...rule,
            required: false,
            ...(raw.disable_all === true ? { enabled: false } : {}),
          })));
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : "INVALID_UPDATE_POLICIES" }, 400);
        }
        return coreStub(env).fetch("https://inventory-core.internal/launcher-update/policies", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ rules, expected_revision: revision, updated_by: user.user_id, emergency_downgrade: true }),
        });
      }
      if (url.pathname === "/api/admin/launcher/update-policies" && request.method === "PUT") {
        const user = await requireUser(request, env, ["ROOT"]);
        const raw = await request.json() as { expected_revision?: unknown; rules?: unknown };
        let rules;
        try { rules = validateLauncherRules(raw.rules); }
        catch (error) { return json({ error: error instanceof Error ? error.message : "INVALID_UPDATE_POLICIES" }, 400); }
        const revision = Number(raw.expected_revision);
        if (!Number.isSafeInteger(revision) || revision < 0) return json({ error: "INVALID_EXPECTED_REVISION" }, 400);
        // Separate deployment gate: a ROOT operator cannot enable an
        // arbitrary version/scope without the owner's GitHub Actions receipt.
        // Missing or mismatching receipts fail closed, prior policy unchanged.
        try {
          await verifyLauncherOwnerApproval(rules);
        } catch (error) {
          return json({
            error: error instanceof Error ? error.message : "OWNER_APPROVAL_REQUIRED",
          }, 409);
        }
        return coreStub(env).fetch("https://inventory-core.internal/launcher-update/policies", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ rules, expected_revision: revision, updated_by: user.user_id }),
        });
      }

      if (request.method === "GET" && url.pathname === "/api/system/capabilities") {
        const core = await checkCore(env);
        return json({
          environment: env.APP_ENV,
          firebase_auth: "firebase_password_authority_with_channel_scoped_app_sessions",
          durable_objects_sqlite: core.ok,
          business_api: {
            version: 1,
            sku_master: "implemented",
            picker_report_withdraw: "implemented",
            reporter_priority_resolve_correction: "implemented",
            three_stage_sla_auto_skip: "implemented",
            auto_skip_modes: ["FIRST_REPORT", "PER_PICKER"],
            admin_monitoring: "implemented",
            mutation_idempotency: "required_request_id",
            operational_v2_ready: core.operational_v2?.ready === true,
            operational_v2_schema_version: core.operational_v2?.schema_version ?? 0,
          },
          realtime_foreground: "websocket_sequence_delta_on_inventory_core",
          background_notifications: "firebase_cloud_messaging",
          runtime_logs: { drive: Boolean(env.LOGS_FOLDER_ID), sources: ["WEB", "ANDROID", "AGENT"], schedule: ["00:00", "06:00", "08:00", "10:00", "12:00", "14:00", "16:00", "18:00", "20:00", "22:00"], android_info_policy: "workmanager_doze_delayed", error_upload: "persist_then_retry_15m", agent_bridge: "firestore_spool_to_drive_5m", web_closed: "server_only_browser_catchup" },
          hr_source_setup: { mode: "web_admin_input", required_input: ["google_sheet_url", "tab_name"], validation: ["valid_google_sheet_link", "exact_tab_name", "configured_employee_code_column", "configured_full_name_column", "configured_contractor_column"], public_setup_endpoint: false },
          root_password_initialized: Boolean(core.root_password_initialized), stable_release: "owner_gated",
        });
      }

      if (url.pathname.startsWith("/api/agent-lite/session/") || url.pathname.startsWith("/api/agent-lite/relay/")) {
        return handleAgentLiteAuth(request, env, {
          getByUsername: username => getUserByUsername(env, username),
          getByUid: uid => getUserByFirebaseUid(env, uid),
          verifyProof: async (user, proof) => {
            try { return await verifyAgentControlProof(env, user, proof); }
            catch (error) {
              if (error instanceof PrivilegedAuthError) throw privilegedAuthErrorResponse(error);
              throw error;
            }
          },
          exchange: customToken => exchangeCustomToken(env, customToken),
          privileged: user => isPrivilegedOneTimeUser(user),
          kick: async (actor,target,requestId) => {
            const picker=await getUserByFirebaseUid(env,target.firebase_uid);
            if(!picker||picker.user_id!==target.user_id||picker.role!=="PICKER"||picker.base_role!=="PICKER"||
              picker.status!=="ACTIVE"||picker.android_session_generation!==target.generation||
              !picker.android_session_started_at)return json({error:"LITE_TARGET_CHANGED"},409);
            // Never force-revoke a newer PDA generation.
            const response=await coreStub(env).fetch("https://inventory-core.internal/auth/revoke-android-session",{
              method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({
                user_id:target.user_id,firebase_uid:target.firebase_uid,revoked_generation:target.generation,
                force_current:false,strict_generation:true,request_id:requestId,issued_by_user_id:actor.userId
              })
            });
            const payload=await response.json() as Record<string,unknown>;
            if(!response.ok||payload.status!=="android_session_revoked")return json({error:"LITE_TARGET_CHANGED"},409);
            const generation=Number(payload.revoked_generation);
            if(!Number.isSafeInteger(generation)||generation!==target.generation+1)return json({error:"LITE_KICK_UNCERTAIN"},502);
            let signalPublished=false;
            try{
              // Existing monotonic maximum transform prevents a late signal
              // from lowering a newer generation fence.
              await publishPickerShiftCutoffRevocation(env,{user_id:target.user_id,firebase_uid:target.firebase_uid,
                revoked_generation:generation,kicked_at_ms:Date.now()});
              signalPublished=true;
            }catch{/* Core revoke is already committed; still converge other paths. */}
            await closeUserRealtime(env,target.user_id,"ANDROID","session-kicked",target.generation);
            await deleteLiteNotificationTargetIfUnchanged(env,target.user_id,target.notification_update_time).catch(()=>undefined);
            await refreshPickerProjectionBestEffort(env,"AGENT_KICK",[{user_id:target.user_id,session_generation:generation}]).catch(()=>undefined);
            if(!signalPublished)return json({error:"PICKER_SESSION_SIGNAL_FAILED",authority_revoked:true,revoked_generation:generation},502);
            return json({status:"OK",revoked_generation:generation});
          },
        });
      }
      if (request.method === "POST" && url.pathname === "/api/auth/privileged-code") return requestPrivilegedCode(request, env);
      if (request.method === "POST" && url.pathname === "/api/auth/privileged-agent-login") return privilegedAgentLogin(request, env);
      if (request.method === "POST" && url.pathname === "/api/auth/login") return login(request, env);
      if (url.pathname.startsWith("/api/obpp1291/")) return handleObppApp(request, env, ctx);
      if (request.method === "POST" && url.pathname === "/api/auth/refresh") return refreshSession(request, env);
      if (request.method === "POST" && url.pathname === "/api/auth/logout") return logoutInteractiveSession(request, env);
      if (request.method === "POST" && url.pathname === "/api/auth/password-reset") return requestPasswordReset(request, env);
      if (request.method === "POST" && url.pathname === "/api/auth/password-reset/confirm") return confirmPasswordReset(request, env);
      if (request.method === "GET" && url.pathname === "/api/auth/me") return json({ user: publicUser(await requireUser(request, env)) });
      if (request.method === "GET" && url.pathname === "/api/auth/android-window") {
        await requireUser(request, env, ["PICKER", "REPORTER", "ADMIN"]);
        return coreStub(env).fetch("https://inventory-core.internal/notifications/alert-window/reconcile");
      }
      if (request.method === "PUT" && url.pathname === "/api/auth/root-role") return setRootEffectiveRole(request, env);
      if (request.method === "PUT" && url.pathname === "/api/auth/change-password") return changePassword(request, env);
      if (request.method === "PUT" && url.pathname === "/api/auth/email") return updateMyAuthEmail(request, env);

      if (request.method === "GET" && url.pathname === "/api/admin/system-status") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        return json({ error: "SYSTEM_STATUS_DISABLED_QUOTA_GUARD" }, 410);
      }

      // D168 single-shot, authenticated network capability probe. No Worker/Core
      // SKU schedule lookup, Durable Object write, Drive/Google request or migration.
      // It is used only on explicit SKU start or authorized WLAN transition.
      if (request.method === "GET" && url.pathname === "/api/agent/d168/network-capability") {
        if (env.APP_ENV !== "beta") return json({ error: "D168_BETA_ONLY" }, 404);
        const actor = await requireAgentUser(request, env, ["ADMIN","PICKPACK_ADMIN"]);
        if (actor.base_role !== actor.role) return json({ error: "AGENT_OPERATOR_REQUIRED" }, 403);
        return json({ status: "reachable", service: "inventory-beta", capability: "D168_WORKER_AUTH" });
      }
      // D167 scoped, source-only SKU sync. Agent auth AND authoritative current
      // Firestore PRIMARY generation are required before every state mutation.
      // GETs are Agent-authenticated but do not query HA or start a WMS export.
      if (url.pathname.startsWith("/api/agent/d167/skus/")) {
        if (env.APP_ENV !== "beta") return json({ error: "D167_BETA_ONLY" }, 404);
        const requestedAction = url.pathname.slice("/api/agent/d167/skus/".length);
        if (request.method === "GET" && (requestedAction === "schedule" || requestedAction === "status")) {
          return authorizedAgentRead(request, env, "sku-" + requestedAction);
        }
        const operator = await requireAgentUser(request, env, ["ADMIN","PICKPACK_ADMIN"]);
        if (operator.base_role !== operator.role) return json({ error: "AGENT_OPERATOR_REQUIRED" }, 403);
        const action = url.pathname.slice("/api/agent/d167/skus/".length);
        if (!["schedule","status","reserve","abort","claim","stage","preview","publish","manual-start"].includes(action))
          return json({ error: "NOT_FOUND" }, 404);
        if (request.method === "GET") {
          if (action !== "schedule" && action !== "status") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
          return coreStub(env).fetch("https://inventory-core.internal/d167/skus/" + action + url.search);
        }
        if (request.method !== "POST" || !["reserve","abort","claim","stage","preview","publish","manual-start"].includes(action))
          return json({ error: "METHOD_NOT_ALLOWED" }, 405);
        let input: Record<string, unknown>;
        try {
          const raw = await request.json();
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "INVALID_JSON" }, 400);
          input = raw as Record<string, unknown>;
        } catch { return json({ error: "INVALID_JSON" }, 400); }
        if (action === "manual-start") {
          const proof=String(input.proof || "");
          const runId=String(input.run_id || "");
          if (!proof || proof.length>128 || !/^[a-f0-9]{32}$/.test(runId))
            return json({error:"D167_MANUAL_PROOF_OR_RUN_INVALID"},403);
          const verified=await verifyCurrentAuthenticationProof(env,operator,proof);
          if (!verified.valid) return json({error:"CURRENT_PASSWORD_INVALID"},403);
          const leader=await verifyD167AgentPrimary(env,
            String(input.instance_id||""),String(input.generation||""));
          if (!leader.valid) return json({error:"NOT_CURRENT_FIREBASE_PRIMARY_"+leader.reason},409);
          // Never forward the credential or trust client-submitted actor/proof mode.
          return coreStub(env).fetch("https://inventory-core.internal/d167/skus/manual-start",{
            method:"POST",headers:{"content-type":"application/json"},
            body:JSON.stringify({
              day_vn:input.day_vn,run_id:runId,manual_start_verified:true,
              actor_user_id:operator.user_id,verified_mode:verified.mode,
              instance_id:input.instance_id,generation:input.generation,
            }),
          });
        }
        // A PICKPACK_ADMIN may run the ordinary already-fenced SKU job,
        // but overriding a same-field Web edit requires an Inventory ADMIN
        // credential. Never trust only the Agent's local Yes/No dialog.
        if (action === "publish" && input.approve_conflicts === true &&
            operator.role !== "ADMIN")
          return json({ error: "D167_ADMIN_CONFLICT_APPROVAL_REQUIRED" }, 403);
        // D168: only reserve may create job ownership. Follow-up writes are
        // fenced by the durable InventoryCore grant, even after HA handoff.
        if (action === "reserve") {
          const leader = await verifyD167AgentPrimary(
            env, String(input.instance_id || ""), String(input.generation || ""),
          );
          if (!leader.valid) return json({ error: "NOT_CURRENT_FIREBASE_PRIMARY_"+leader.reason }, 409);
          input.primary_verified = true;
        } else if (!/^[a-f0-9]{64}$/.test(String(input.job_grant || ""))) {
          return json({ error:"SKU_JOB_GRANT_REQUIRED" },403);
        }
        const operation = await coreStub(env).fetch("https://inventory-core.internal/d167/skus/" + action, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, actor_user_id: operator.user_id,
            actor_display: [String(operator.display_name || "").trim(),
              String(operator.employee_code || "").trim()].filter(Boolean).join(" · ").slice(0,120)
              || "Tài khoản Agent đã xác thực" }),
        });
        if (action !== "publish" || !operation.ok) return operation;
        const published = await operation.clone().json() as {
          status?:string; sku_day_first_full?:boolean; catalog_changed?:boolean;
        };
        // First daily FULL must unlock Web/PDA even if every product row is
        // semantically unchanged. DELTA with only area changes must not wake PDA.
        if (published.status !== "DONE" ||
            (published.sku_day_first_full !== true && published.catalog_changed !== true))
          return operation;
        ctx.waitUntil((async () => {
          try {
            await coreStub(env).fetch("https://inventory-core.internal/realtime/broadcast", {
              method:"POST",headers:{"content-type":"application/json"},
              body:JSON.stringify({event:"sku_catalog_updated",scopes:["sku_catalog"],
                tags:["role:PICKER","role:REPORTER","role:ADMIN"],
                metadata:{source:"AGENT_SKU_VERIFIED",first_full:published.sku_day_first_full===true}}),
            });
            if (!env.GOOGLE_RUNTIME_SA_JSON) return;
            const targets = await coreStub(env).fetch("https://inventory-core.internal/notifications/targets",{
              method:"POST",headers:{"content-type":"application/json"},
              body:JSON.stringify({roles:["PICKER","REPORTER","ADMIN"],user_ids:[]}),
            });
            if (!targets.ok) return;
            const body = await targets.json() as {tokens?:string[]};
            if (!body.tokens?.length) return;
            await sendFcmNotifications(env.GOOGLE_RUNTIME_SA_JSON,
              env.FIREBASE_PROJECT_ID,body.tokens,{
                title:"",body:"",data:{event:"sku_catalog_updated",source:"AGENT_SKU_VERIFIED"},
              });
          } catch {
            // Best effort delivery: never undo committed catalog or re-run WMS.
          }
        })());
        return operation;
      }

      // D173-E278: failure-only Owner notice; Agent auth + recent PRIMARY lease
      // + one durable InventoryCore claim. No continuous polling or D172 data.
      if (request.method === "POST" && url.pathname === "/api/agent/d173/confirm-incident") {
        if (env.APP_ENV !== "beta") return json({ error: "D173_BETA_ONLY" }, 404);
        await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        let body: {
          action?: "FAILED" | "RECOVERED";
          incident_id?: string;
          agent_instance_id?: string;
          generation?: string;
          machine?: string;
          reason?: "SESSION_EXPIRED" | "WEB_CONFIRM_UNAVAILABLE";
          standby?: "NOT_TRANSFERRED" | "TRANSFERRED" | "NO_READY_STANDBY";
          healthy_for_ms?: number;
        } = {};
        try { body = await request.json() as typeof body; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const action = String(body.action || "");
        const incidentId = String(body.incident_id || "").trim();
        const instance = String(body.agent_instance_id || "").trim();
        const generation = String(body.generation || "").trim();
        const machine = String(body.machine || "").trim();
        const reason = String(body.reason || "");
        const standby = String(body.standby || "");
        if (!["FAILED", "RECOVERED"].includes(action) ||
            !/^[a-f0-9]{32}$/.test(incidentId) ||
            !/^[A-Za-z0-9:_-]{6,150}$/.test(instance) ||
            !/^[A-Za-z0-9-]{16,150}$/.test(generation) ||
            !/^[A-Za-z0-9._-]{1,64}$/.test(machine) ||
            !["SESSION_EXPIRED", "WEB_CONFIRM_UNAVAILABLE"].includes(reason) ||
            !["NOT_TRANSFERRED", "TRANSFERRED", "NO_READY_STANDBY"].includes(standby))
          return json({ error: "INVALID_INCIDENT" }, 400);
        const proven = await verifyIncidentReporter(env, instance, generation);
        if (!proven) return json({ error: "PRIMARY_LEASE_NOT_VERIFIED" }, 403);
        const payload = {
          action, incident_id: incidentId,
          healthy_for_ms: action === "RECOVERED" ? body.healthy_for_ms : 0,
        };
        const coreUrl = "https://inventory-core.internal/d173/confirm-incident";
        const coreRequest = (value: Record<string, unknown>) =>
          coreStub(env).fetch(coreUrl, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify(value),
          });
        const claimed = await coreRequest(payload);
        if (!claimed.ok) return json({ error: "INCIDENT_CLAIM_FAILED" }, 503);
        const claim = await claimed.json() as { status?: string; should_send?: boolean };
        if (!claim.should_send) return json({ status: claim.status || "SUPPRESSED", mail_sent: false });
        const message = buildConfirmIncidentMail({
          incidentId, machine,
          reason: reason as "SESSION_EXPIRED" | "WEB_CONFIRM_UNAVAILABLE",
          standby: standby as "NOT_TRANSFERRED" | "TRANSFERRED" | "NO_READY_STANDBY",
          atMs: Date.now(),
        });
        try {
          await sendProjectEmail(env, PROJECT_ADMIN_EMAIL, message.subject, message.body);
          await coreRequest({ action: "SENT", incident_id: incidentId });
          return json({ status: "SENT", mail_sent: true });
        } catch {
          try { await coreRequest({ action: "FAILED_SEND", incident_id: incidentId }); }
          catch { /* Claimed incident still prevents duplicate email on retry. */ }
          return json({ error: "INCIDENT_MAIL_SEND_FAILED", mail_sent: false }, 503);
        }
      }

      if (request.method === "POST" && url.pathname === "/api/agent/reauth") {
        return privilegedAgentReauth(request, env);
      }

      // E185: only named privileged operators may remotely control Agents.
      // Issuing requires a fresh password/OTP on the same authenticated identity.
      if (request.method === "POST" && url.pathname === "/api/agent/remote-control/issue") {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        if (!["admin", "tamnv2", "vps"].includes(privilegedLoginName(operator)))
          return json({ error: "REMOTE_AGENT_CONTROL_FORBIDDEN" }, 403);
        let body: {
          target_agent_id?: string; target_agent_user_id?: string;
          action?: string; proof?: string;
        } = {};
        try { body = (await request.json()) as typeof body; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const target = String(body.target_agent_id || "").trim();
        const targetUser = String(body.target_agent_user_id || "").trim();
        const action = String(body.action || "").trim();
        if (!/^[A-Za-z0-9._:-]{8,160}$/.test(target) ||
            !/^[A-Za-z0-9._:-]{1,128}$/.test(targetUser) ||
            !["LOGOUT_USER", "EXIT_AGENT"].includes(action))
          return json({ error: "INVALID_AGENT_CONTROL" }, 400);
        let verified = false;
        try { verified = await verifyAgentControlProof(env, operator, String(body.proof || "")); }
        catch (error) {
          if (error instanceof PrivilegedAuthError) return privilegedAuthErrorResponse(error);
          return json({ error: "AGENT_REAUTH_FAILED" }, 403);
        }
        if (!verified) return json({ error: "CURRENT_PASSWORD_INVALID" }, 403);
        const commandId = crypto.randomUUID();
        const issued = await coreStub(env).fetch("https://inventory-core.internal/agent-remote/issue", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            command_id: commandId, target_agent_id: target,
            target_agent_user_id: targetUser, action, issued_by_user_id: operator.user_id,
          }),
        });
        if (!issued.ok) return json(await issued.json(), issued.status);
        const value = await issued.json() as { expires_at_ms?: number };
        try {
          await publishAgentRemoteCommand(env, {
            command_id: commandId, target_agent_id: target,
            action, issued_at_ms: Date.now(), expires_at_ms: Number(value.expires_at_ms || 0),
          });
        } catch {
          return json({ error: "AGENT_COMMAND_SIGNAL_NOT_DELIVERED", issued: true }, 502);
        }
        return json({ status: "dispatched", command_id: commandId });
      }

      // Receiver must obtain one-time Core authorization before doing anything
      // destructive; a forged Firestore hint cannot directly log out or exit.
      if (request.method === "POST" && url.pathname === "/api/agent/remote-control/claim") {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        let body: { command_id?: string; agent_instance_id?: string } = {};
        try { body = (await request.json()) as typeof body; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const commandId = String(body.command_id || "").trim();
        const agentId = String(body.agent_instance_id || "").trim();
        if (!/^[a-f0-9-]{36}$/.test(commandId) ||
            !/^[A-Za-z0-9._:-]{8,160}$/.test(agentId))
          return json({ error: "INVALID_AGENT_CLAIM" }, 400);
        const result = await coreStub(env).fetch("https://inventory-core.internal/agent-remote/claim", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            command_id: commandId, agent_instance_id: agentId, claimant_user_id: privilegedLoginName(operator),
          }),
        });
        return json(await result.json(), result.status);
      }

      // E185: authenticated Agent controls only the exact Web session shown
      // in the roster. A later login has a different generation and survives.
      if (request.method === "POST" && url.pathname === "/api/agent/web-session/kick") {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        let body: { user_id?: string; session_generation?: number; proof?: string } = {};
        try { body = (await request.json()) as typeof body; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const target = String(body.user_id || "").trim();
        const generation = Math.trunc(Number(body.session_generation || 0));
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(target) || generation < 1)
          return json({ error: "INVALID_WEB_SESSION" }, 400);
        let verified = false;
        try { verified = await verifyAgentControlProof(env, operator, String(body.proof || "")); }
        catch (error) {
          if (error instanceof PrivilegedAuthError) return privilegedAuthErrorResponse(error);
          return json({ error: "AGENT_REAUTH_FAILED" }, 403);
        }
        if (!verified) return json({ error: "CURRENT_PASSWORD_INVALID" }, 403);
        const result = await coreStub(env).fetch("https://inventory-core.internal/auth/revoke-web-session", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user_id: target, expected_generation: generation, issued_by_user_id: operator.user_id,
          }),
        });
        const payload = await result.json() as Record<string, unknown>;
        if (!result.ok) return json(payload, result.status);
        await closeUserRealtime(env, target, "WEB", "session-kicked", generation);
        return json({ status: "web_session_revoked", user_id: target, session_generation: generation });
      }

      // D173-E096 exact named privileged logins, read-only usage monitoring.
      // Never call coreStub or business writes from this handler.
      if (request.method === "GET" && url.pathname === "/api/agent/vps-usage") {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        if (operator.base_role !== operator.role ||
            !["vps", "admin", "tamnv2"].includes(String(operator.employee_code || "").trim().toLowerCase()))
          return json({error:"VPS_USAGE_FORBIDDEN"},403);
        const window = url.searchParams.get("window") || "24h";
        if (!["24h","7d","30d","cycle"].includes(window))
          return json({error:"VPS_USAGE_INVALID_WINDOW"},400);
        const usage = await collectVpsUsage(env,window);
        return new Response(JSON.stringify(usage), {status:200, headers:{
          "content-type":"application/json;charset=utf-8",
          "cache-control":"private, no-store",
          "x-content-type-options":"nosniff"
        }});
      }

      if (request.method === "POST" && url.pathname === "/api/agent/d166/usage") {
        if (env.APP_ENV !== "beta") return json({error:"D166_BETA_ONLY"},404);
        const diagnosticResponse = await authorizedAgentRead(request, env, "usage-diagnostics");
        if (!diagnosticResponse.ok) return diagnosticResponse;
        let body: {start_at?:string;end_at?:string}={};
        try {body=(await request.json()) as typeof body;} catch {return json({error:"D166_INVALID_JSON"},400);}
        const a=String(body.start_at || "");
        const b=String(body.end_at || "");
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(a) ||
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(b))
          return json({error:"D166_INVALID_WINDOW"},400);
        const start=new Date(a), end=new Date(b), now=Date.now();
        if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) ||
            end.getTime()<=start.getTime() || end.getTime()-start.getTime()>24*60*60*1000 ||
            end.getTime()>now+5*60*1000 || start.getTime()<now-26*60*60*1000)
          return json({error:"D166_WINDOW_OUT_OF_SCOPE"},400);
        const value=await collectD166Cf(env,start,end);
        // Diagnostics share the live Agent authorization invocation above.
        // The snapshot is local counters, never a provider request or SQL export.
        let inventorycoreDiagnostics: unknown = {status:"UNAVAILABLE"};
        try {
          inventorycoreDiagnostics=await diagnosticResponse.json();
        } catch {
          inventorycoreDiagnostics={status:"INTERNAL_READ_UNAVAILABLE"};
        }
        return json({ok:true,service:"SUPRA_D166_CLOUDFLARE_WORKER_READONLY",project:"supra-inventory-beta",
          generated_at:new Date().toISOString(),cloudflare:value,d167_inventorycore_diagnostics:inventorycoreDiagnostics});
      }

      if (request.method === "GET" && url.pathname === "/api/agent/log-day-folder") {
        if (env.APP_ENV !== "beta") return json({ error: "LOG_DAY_BETA_ONLY" }, 404);
        // Authorized Agent session only. The folder ID is metadata needed
        // by the Apps Script uploader; never return OAuth material.
        await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        const selected = await resolveRuntimeLogDayForAgent(env);
        return json({ ok: true, archive_date: selected.dateKey, folder_id: selected.id,
          source: "INVENTORY_CORE_CANONICAL_DAY" });
      }

      if (request.method === "POST" && url.pathname === "/api/agent/logs/upload") {
        const user = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        try {
          const body = await request.json() as Record<string, unknown>;
          return json(await uploadAgentRuntimeLog(env, user, body));
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : "AGENT_R2_UPLOAD_FAILED" }, 400);
        }
      }

      if (request.method === "GET" && url.pathname === "/api/agent/usage") {
        return json({ error: "USAGE_RETIRED_D136" }, 410);
      }

      if (request.method === "GET" && url.pathname === "/api/admin/pda-app") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        try {
          return json({ status: "ok", release: await latestPdaAppRelease() });
        } catch (error) {
          return json({ error: "PDA_RELEASE_CHANNEL_UNAVAILABLE", message: error instanceof Error ? error.message : "release_channel_unavailable" }, 502);
        }
      }
      if (request.method === "GET" && url.pathname === "/api/admin/agent-app") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        try {
          return json({ status: "ok", release: await latestAgentAppRelease() });
        } catch (error) {
          return json({ error: "AGENT_RELEASE_CHANNEL_UNAVAILABLE", message: error instanceof Error ? error.message : "release_channel_unavailable" }, 502);
        }
      }

      if (url.pathname.startsWith("/api/__beta_load_test__/")) {
        if (!(await loadTestAuthorized(request, env))) return json({ error: "NOT_FOUND" }, 404);

        if (request.method === "GET" && url.pathname === "/api/__beta_load_test__/prepare") {
          const pickers = Math.max(1, Math.min(200, Number(url.searchParams.get("pickers") || 100)));
          const skus = Math.max(1, Math.min(1000, Number(url.searchParams.get("skus") || 400)));
          return coreStub(env).fetch(`https://inventory-core.internal/admin/load-test/candidates?pickers=${pickers}&skus=${skus}`);
        }

        if (request.method === "POST" && url.pathname === "/api/__beta_load_test__/session") {
          if (!env.GOOGLE_RUNTIME_SA_JSON || !env.FIREBASE_WEB_API_KEY) return json({ error: "AUTH_RUNTIME_NOT_CONFIGURED" }, 503);
          let body: { user_id?: string } = {};
          try { body = (await request.json()) as { user_id?: string }; } catch { body = {}; }
          const userId = String(body.user_id || "").trim();
          const user = userId ? await getUserById(env, userId) : null;
          if (!user || user.role !== "PICKER" || user.status !== "ACTIVE" || !user.employee_code) {
            return json({ error: "INVALID_LOAD_TEST_PICKER" }, 400);
          }
          const firebaseUid = await ensureFirebaseUid(env, user);
          const customToken = await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON, firebaseUid, {
            app_role: "PICKER",
            app_base_role: user.base_role,
            app_user_id: user.user_id,
            employee_code: user.employee_code,
          });
          try {
            const session = await exchangeCustomToken(env, customToken);
            return json({
              id_token: session.id_token,
              expires_in: session.expires_in,
              user: {
                user_id: user.user_id,
                employee_code: user.employee_code,
                display_name: user.display_name,
                role: "PICKER",
              },
            });
          } catch (error) {
            return json({ error: "LOAD_TEST_SESSION_FAILED", message: error instanceof Error ? error.message : "session_failed" }, 502);
          }
        }

        if (request.method === "GET" && url.pathname === "/api/__beta_load_test__/snapshot") {
          return json(await collectSystemStatus(env, false, false));
        }

        if (request.method === "POST" && url.pathname === "/api/__beta_load_test__/record") {
          let body: Record<string, unknown> = {};
          try { body = (await request.json()) as Record<string, unknown>; } catch { return json({ error: "INVALID_JSON" }, 400); }
          return coreStub(env).fetch("https://inventory-core.internal/admin/load-test/result", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
        }

        return json({ error: "NOT_FOUND" }, 404);
      }

      if (request.method === "POST" && url.pathname === "/api/agent/support-log-request") {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        if (operator.base_role !== operator.role) return json({ error: "AGENT_OPERATOR_REQUIRED" }, 403);
        const login = String(operator.employee_code || "").trim().toLowerCase();
        if (!["admin", "tamnv2", "vps"].includes(login)) return json({ error: "D161_PRIVILEGED_AGENT_REQUIRED" }, 403);
        let body: { request_id?: string } = {};
        try {
          body = (await request.json()) as { request_id?: string };
        } catch {
          return json({ error: "INVALID_JSON" }, 400);
        }
        const requestId = String(body.request_id || "").trim();
        if (!/^support-[A-Za-z0-9]{16,80}$/.test(requestId)) {
          return json({ error: "INVALID_SUPPORT_LOG_REQUEST" }, 400);
        }
        const now = Date.now();
        const expiresAtMs = now + 120_000;
        const traceId = requestId;
        const claimResponse = await coreStub(env).fetch("https://inventory-core.internal/support-log-request/claim", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            request_id: requestId,
            issued_by_user_id: operator.user_id,
            expires_at_ms: expiresAtMs,
            trace_id: traceId,
          }),
        });
        const claim = await claimResponse.json() as {
          claimed?: boolean;
          idempotent_replay?: boolean;
          issued_at_ms?: number;
          expires_at_ms?: number;
          error?: string;
        };
        if (!claimResponse.ok) return json(claim, claimResponse.status);
        if (claim.claimed !== true) {
          return json({
            status: "support_log_request_accepted",
            request_id: requestId,
            trace_id: traceId,
            idempotent_replay: true,
            expires_at_ms: Number(claim.expires_at_ms || expiresAtMs),
          });
        }

        const issuedAtMs = Number(claim.issued_at_ms || now);
        const claimedExpiresAtMs = Number(claim.expires_at_ms || expiresAtMs);
        const propagation: Record<string, unknown> = {
          agent_control: "DEFERRED",
          realtime: "DEFERRED",
          android_fcm: "DEFERRED",
        };

        try {
          await publishAgentSupportLogRequest(env, {
            request_id: requestId,
            trace_id: traceId,
            issued_at_ms: issuedAtMs,
            expires_at_ms: claimedExpiresAtMs,
            issued_by_user_id: operator.user_id,
            issued_by_login: login,
          });
          propagation.agent_control = "PUBLISHED";
        } catch (error) {
          propagation.agent_control = error instanceof Error ? error.message.slice(0, 120) : "FAILED";
        }

        try {
          const realtimeResponse = await coreStub(env).fetch("https://inventory-core.internal/realtime/broadcast", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              event: "support_log_request",
              scopes: ["support_log_request"],
              tags: ["role:PICKER", "role:REPORTER", "role:ADMIN", "role:PICKPACK_ADMIN", "role:ROOT"],
              metadata: {
                request_id: requestId,
                trace_id: traceId,
                issued_at_ms: issuedAtMs,
                expires_at_ms: claimedExpiresAtMs,
                source: "D161_GLOBAL_SUPPORT_LOG",
              },
            }),
          });
          const realtime = await realtimeResponse.json() as Record<string, unknown>;
          propagation.realtime = realtimeResponse.ok ? realtime : { error: realtime.error || realtimeResponse.status };
        } catch {
          propagation.realtime = "FAILED";
        }

        if (env.GOOGLE_RUNTIME_SA_JSON) {
          try {
            const targetResponse = await coreStub(env).fetch("https://inventory-core.internal/notifications/targets", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                roles: ["PICKER", "REPORTER", "ADMIN"],
              }),
            });
            const target = await targetResponse.json() as { tokens?: string[] };
            const tokens = Array.isArray(target.tokens) ? target.tokens : [];
            const delivery = await sendFcmNotifications(
              env.GOOGLE_RUNTIME_SA_JSON,
              env.FIREBASE_PROJECT_ID,
              tokens,
              {
                title: "SUPRA Inventory · Yêu cầu log hỗ trợ",
                body: "Hệ thống đang thu thập log chẩn đoán.",
                data: {
                  event: "support_log_request",
                  request_id: requestId,
                  trace_id: traceId,
                  issued_at_ms: String(issuedAtMs),
                  expires_at_ms: String(claimedExpiresAtMs),
                  source: "D161_GLOBAL_SUPPORT_LOG",
                },
              },
            );
            propagation.android_fcm = { sent: delivery.sent, failed: delivery.failed };
            if (delivery.invalidTokens.length) {
              await coreStub(env).fetch("https://inventory-core.internal/notifications/disable-tokens", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ tokens: delivery.invalidTokens }),
              }).catch(() => undefined);
            }
          } catch {
            propagation.android_fcm = "FAILED";
          }
        }

        return json({
          status: "support_log_request_accepted",
          request_id: requestId,
          trace_id: traceId,
          issued_at_ms: issuedAtMs,
          expires_at_ms: claimedExpiresAtMs,
          idempotent_replay: false,
          propagation,
        });
      }

      if (
        (request.method === "GET" && url.pathname === "/api/agent/picker-session/revoke-all-preview") ||
        (request.method === "POST" && url.pathname === "/api/agent/picker-session/revoke-all")
      ) {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        if (operator.base_role !== operator.role) return json({ error: "AGENT_OPERATOR_REQUIRED" }, 403);
        const login = String(operator.employee_code || "").trim().toLowerCase();
        if (!["admin", "tamnv2", "vps"].includes(login)) return json({ error: "D161_PRIVILEGED_AGENT_REQUIRED" }, 403);

        if (request.method === "GET") {
          const countResponse = await coreStub(env).fetch("https://inventory-core.internal/auth/picker-android-session-count");
          const countPayload = await countResponse.json() as Record<string, unknown>;
          return json(countPayload, countResponse.status);
        }

        let body: { request_id?: string } = {};
        try {
          body = (await request.json()) as { request_id?: string };
        } catch {
          return json({ error: "INVALID_JSON" }, 400);
        }
        const requestId = String(body.request_id || "").trim();
        if (!/^[A-Za-z0-9._:-]{8,160}$/.test(requestId)) {
          return json({ error: "INVALID_BULK_REVOKE_COMMAND" }, 400);
        }

        const revokeResponse = await coreStub(env).fetch("https://inventory-core.internal/auth/revoke-all-picker-android-sessions", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            request_id: requestId,
            issued_by_user_id: operator.user_id,
          }),
        });
        const revokePayload = await revokeResponse.json() as {
          status?: string;
          request_id?: string;
          affected?: number;
          idempotent_replay?: boolean;
          targets?: Array<{ user_id?: string; revoked_generation?: number }>;
          error?: string;
        };
        if (!revokeResponse.ok) return json(revokePayload, revokeResponse.status);

        const targets = Array.isArray(revokePayload.targets) ? revokePayload.targets.slice(0, 2000) : [];
        const userIds = targets.map((item) => String(item.user_id || "").trim()).filter(Boolean);
        if (userIds.length) {
          await clearPickerNotificationTargets(env, userIds).catch(() => undefined);
          await coreStub(env).fetch("https://inventory-core.internal/realtime/close-users", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              user_ids: userIds,
              client_type: "ANDROID",
              reason: "session-changed",
            }),
          }).catch(() => undefined);
          await refreshPickerProjectionBestEffort(
            env,
            "D161_BULK_PICKER_REVOKE",
            targets
              .map((item) => ({
                user_id: String(item.user_id || ""),
                session_generation: Math.max(0, Math.trunc(Number(item.revoked_generation || 0))),
              }))
              .filter((item) => item.user_id && item.session_generation > 0),
          ).catch(() => undefined);
        }

        return json({
          status: String(revokePayload.status || "bulk_picker_android_sessions_revoked"),
          request_id: requestId,
          affected: Math.max(0, Math.trunc(Number(revokePayload.affected || userIds.length))),
          idempotent_replay: revokePayload.idempotent_replay === true,
        });
      }

      if (request.method === "POST" && url.pathname === "/api/agent/picker-session/revoke") {
        const operator = await requireAgentUser(request, env, ["ADMIN", "PICKPACK_ADMIN"]);
        if (operator.base_role !== operator.role) return json({ error: "AGENT_OPERATOR_REQUIRED" }, 403);
        let body: {
          user_id?: string;
          firebase_uid?: string;
          revoked_generation?: number;
          request_id?: string;
          agent_instance_id?: string;
        } = {};
        try {
          body = (await request.json()) as typeof body;
        } catch {
          return json({ error: "INVALID_JSON" }, 400);
        }
        const userId = String(body.user_id || "").trim();
        const firebaseUid = String(body.firebase_uid || "").trim();
        const revokedGeneration = Math.max(0, Math.trunc(Number(body.revoked_generation || 0)));
        const suppliedRequestId = String(body.request_id || "").trim();
        const agentInstanceId = String(body.agent_instance_id || "").trim().slice(0, 180);
        if (!userId || !firebaseUid || revokedGeneration <= 0) {
          return json({ error: "INVALID_PICKER_SESSION" }, 400);
        }
        if (suppliedRequestId && !/^[A-Za-z0-9._:-]{8,160}$/.test(suppliedRequestId)) {
          return json({ error: "INVALID_SINGLE_REVOKE_COMMAND" }, 400);
        }
        const requestId = suppliedRequestId || ("legacy-" + crypto.randomUUID().replaceAll("-", ""));

        const response = await coreStub(env).fetch("https://inventory-core.internal/auth/revoke-android-session", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user_id: userId,
            firebase_uid: firebaseUid,
            revoked_generation: revokedGeneration,
            force_current: true,
            request_id: requestId,
            issued_by_user_id: operator.user_id,
          }),
        });
        const payload = await response.json() as Record<string, unknown>;
        if (!response.ok) return json(payload, response.status);

        const authoritativeGeneration = Math.max(
          0,
          Math.trunc(Number(payload.revoked_generation || revokedGeneration)),
        );
        if (authoritativeGeneration <= 0) {
          return json({ error: "INVALID_REVOKE_RESPONSE", request_id: requestId }, 502);
        }

        // v109+ sends one idempotent command and lets Worker publish the existing
        // per-Picker generation fence only after InventoryCore authority commits.
        // Older Agents supplied no request_id and already wrote that same fence.
        if (suppliedRequestId) {
          try {
            await publishPickerSessionRevocation(env, {
              user_id: userId,
              firebase_uid: firebaseUid,
              revoked_generation: authoritativeGeneration,
              kicked_at_ms: Date.now(),
              issued_by_user_id: operator.user_id,
              issued_by_agent_instance_id: agentInstanceId,
            });
          } catch {
            return json({
              error: "PICKER_SESSION_SIGNAL_FAILED",
              authority_revoked: true,
              request_id: requestId,
              revoked_generation: authoritativeGeneration,
            }, 502);
          }
        }

        await closeUserRealtime(env, userId, "ANDROID");
        if (payload.status === "android_session_revoked" || payload.status === "android_session_already_superseded") {
          await mirrorPickerNotificationTarget(env, {
            user_id: userId,
            device_id: "",
            platform: "ANDROID",
            enabled: false,
          }).catch(() => undefined);
        }
        await refreshPickerProjectionBestEffort(
          env,
          "AGENT_KICK",
          [{ user_id: userId, session_generation: authoritativeGeneration }],
        ).catch(() => undefined);
        return json({
          ...payload,
          request_id: requestId,
          revoked_generation: authoritativeGeneration,
          session_signal: suppliedRequestId ? "PUBLISHED_AFTER_AUTHORITY" : "LEGACY_AGENT_DIRECT",
        });
      }

      if (request.method === "POST" && url.pathname === "/api/diagnostics/dnd/upload") {
        if (env.APP_ENV !== "beta") return json({ error: "NOT_FOUND" }, 404);
        if (request.headers.get("x-dnd-diagnostic-version") !== "1") return json({ error: "DND_DIAGNOSTIC_HEADER_REQUIRED" }, 400);
        const declaredLength = Number(request.headers.get("content-length") || "0");
        if (declaredLength > 20_000) return json({ error: "DND_DIAGNOSTIC_PAYLOAD_TOO_LARGE" }, 413);

        let raw = "";
        try { raw = await request.text(); } catch { return json({ error: "INVALID_BODY" }, 400); }
        if (!raw || raw.length > 20_000) return json({ error: "DND_DIAGNOSTIC_PAYLOAD_TOO_LARGE" }, 413);

        let input: Record<string, unknown> = {};
        try { input = JSON.parse(raw) as Record<string, unknown>; } catch { return json({ error: "INVALID_JSON" }, 400); }
        if (input.schema !== "dnd-diagnostic-v1") return json({ error: "INVALID_DND_DIAGNOSTIC_SCHEMA" }, 400);

        const identity = dndDiagnosticRecord(input.identity);
        const build = dndDiagnosticRecord(input.build);
        const profile = dndDiagnosticRecord(input.profile);
        const dnd = dndDiagnosticRecord(input.dnd);
        const packageName = dndDiagnosticString(identity.package, 100);
        const deviceHash = dndDiagnosticString(identity.device_id_hash, 32).toLowerCase();
        if (packageName !== "cd.cc.supra.inventory.dnddiag" || !/^[a-f0-9]{16}$/.test(deviceHash)) {
          return json({ error: "INVALID_DND_DIAGNOSTIC_IDENTITY" }, 400);
        }

        const ip = dndDiagnosticString(request.headers.get("cf-connecting-ip") || "unknown", 80);
        const rateKey = ip + "|" + deviceHash;
        const now = Date.now();
        const last = dndDiagnosticLastUpload.get(rateKey) || 0;
        if (now - last < 10_000) return json({ error: "DND_DIAGNOSTIC_RATE_LIMITED" }, 429);
        dndDiagnosticLastUpload.set(rateKey, now);
        if (dndDiagnosticLastUpload.size > 256) {
          const cutoff = now - 60 * 60_000;
          for (const [key, seenAt] of dndDiagnosticLastUpload) if (seenAt < cutoff) dndDiagnosticLastUpload.delete(key);
        }

        const generatedAt = dndDiagnosticString(input.generated_at, 80);
        const allowedPayload = {
          schema: "dnd-diagnostic-v1",
          build: {
            manufacturer: dndDiagnosticString(build.manufacturer, 80),
            brand: dndDiagnosticString(build.brand, 80),
            model: dndDiagnosticString(build.model, 80),
            device: dndDiagnosticString(build.device, 80),
            product: dndDiagnosticString(build.product, 80),
            board: dndDiagnosticString(build.board, 80),
            hardware: dndDiagnosticString(build.hardware, 80),
            bootloader: dndDiagnosticString(build.bootloader, 120),
            id: dndDiagnosticString(build.id, 120),
            display: dndDiagnosticString(build.display, 180),
            fingerprint: dndDiagnosticString(build.fingerprint, 300),
            sdk_int: Number(build.sdk_int || 0),
            release: dndDiagnosticString(build.release, 40),
            incremental: dndDiagnosticString(build.incremental, 120),
            security_patch: dndDiagnosticString(build.security_patch, 40),
          },
          identity: {
            device_id_hash: deviceHash,
            package: packageName,
            uid: Number(identity.uid || 0),
            derived_user_id: Number(identity.derived_user_id || 0),
            first_install_time: Number(identity.first_install_time || 0),
            last_update_time: Number(identity.last_update_time || 0),
          },
          profile: {
            managed_profile: profile.managed_profile === true,
            restriction_adjust_volume: profile.restriction_adjust_volume === true,
            restriction_config_sound: profile.restriction_config_sound === true,
            restriction_config_settings: profile.restriction_config_settings === true,
            this_app_device_owner: profile.this_app_device_owner === true,
            this_app_profile_owner: profile.this_app_profile_owner === true,
          },
          dnd: {
            manifest_declares_access_notification_policy: dnd.manifest_declares_access_notification_policy === true,
            manifest_permission_check: Number(dnd.manifest_permission_check ?? -1),
            is_notification_policy_access_granted: dnd.is_notification_policy_access_granted === true,
            notifications_enabled: dnd.notifications_enabled === true,
            current_interruption_filter: Number(dnd.current_interruption_filter ?? -1),
            secure_policy_list_readable: dnd.secure_policy_list_readable === true,
            secure_policy_list_contains_self: dnd.secure_policy_list_contains_self === true,
            secure_policy_list_count: Number(dnd.secure_policy_list_count || 0),
            condition_provider_list_readable: dnd.condition_provider_list_readable === true,
            condition_provider_list_contains_self: dnd.condition_provider_list_contains_self === true,
            condition_provider_list_count: Number(dnd.condition_provider_list_count || 0),
            channel_before_exists: dnd.channel_before_exists === true,
            channel_before_importance: Number(dnd.channel_before_importance ?? -1),
            channel_before_can_bypass_dnd: dnd.channel_before_can_bypass_dnd === true,
            channel_create_attempted: dnd.channel_create_attempted === true,
            channel_create_error: dndDiagnosticString(dnd.channel_create_error, 300),
            channel_after_exists: dnd.channel_after_exists === true,
            channel_after_importance: Number(dnd.channel_after_importance ?? -1),
            channel_after_can_bypass_dnd: dnd.channel_after_can_bypass_dnd === true,
            global_zen_mode: Number(dnd.global_zen_mode ?? -999),
          },
        };

        try {
          return json(await uploadRuntimeLog(env, {
            user_id: "dnd-diagnostic",
            employee_code: null,
            display_name: "DND Diagnostic",
            role: "DIAGNOSTIC",
          }, {
            source: "ANDROID",
            severity: "INFO",
            reason: "manual_dnd_diagnostic",
            generated_at: generatedAt,
            device: {
              device_id: "dnddiag-" + deviceHash,
              manufacturer: allowedPayload.build.manufacturer,
              model: allowedPayload.build.model,
              sdk_int: allowedPayload.build.sdk_int,
              package: packageName,
              version_name: "1.0-dnddiag",
            },
            payload: allowedPayload,
          }));
        } catch (error) {
          return json({ error: "DND_DIAGNOSTIC_UPLOAD_FAILED", message: error instanceof Error ? error.message : "upload_failed" }, 502);
        }
      }

      if (request.method === "POST" && url.pathname === "/api/logs/upload") {
        // A v2 client seals its own payload bytes, so the digest can only be
        // re-checked against the payload member that actually arrived. The body
        // is therefore read exactly once, as text, and kept for verification
        // instead of being re-serialised from the parsed object.
        const read = await readBoundedJsonBody(request);
        if (read.tooLarge) return json({ error: "LOG_TOO_LARGE" }, 413);
        const body = read.body;
        const user = await requireRuntimeLogUser(request, env, body);
        try {
          return json(await uploadRuntimeLog(env, user, body, false, read.rawBodyText));
        } catch (error) {
          return json({ error: "LOG_UPLOAD_FAILED", message: error instanceof Error ? error.message : "log_upload_failed" }, 502);
        }
      }
      // D166 Launcher incident: explicit ROOT-only read of existing Core buffer.
      // No additional polling, content export, Drive mutation or new service.
      if (request.method === "GET" && url.pathname === "/api/admin/launcher/logs/diagnostics") {
        const operator = await requireUser(request, env, ["ROOT"]);
        if (operator.base_role !== "ROOT") return json({ error: "ROOT_REQUIRED" }, 403);
        try {
          const [report, drive] = await Promise.all([
            coreJson<Record<string, unknown>>(env, "/runtime-logs/launcher-diagnostics"),
            probeLauncherArchiveFolder(env),
          ]);
          return json({ ...report, drive_folder_check: drive });
        } catch {
          return json({ error: "LAUNCHER_LOG_DIAGNOSTICS_UNAVAILABLE" }, 503);
        }
      }

      if (request.method === "POST" && url.pathname === "/api/root/r2-logs/capability") {
        const operator = await requireUser(request, env, ["ROOT"]);
        if (operator.base_role !== "ROOT") return json({ error: "ROOT_REQUIRED" }, 403);
        const tokenBytes = new Uint8Array(32); crypto.getRandomValues(tokenBytes);
        const token = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, "0")).join("");
        const capabilityId = crypto.randomUUID(); const expiresAt = new Date(Date.now() + ROOT_LOG_LIMITS.maxCapabilityTtlMs).toISOString();
        try {
          await coreJson(env, "/runtime-logs/root-r2/capability", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability_id: capabilityId, token_sha256: await r2LogTokenHash(token), actor_id: operator.user_id, expires_at: expiresAt }) });
          return json({ capability: token, capability_id: capabilityId, expires_at: expiresAt, scope: "r2-logs:read" }, 201);
        } catch { return json({ error: "R2_CAPABILITY_ISSUE_FAILED" }, 503); }
      }

      // AI log-read grants are managed only by a genuine ROOT session (role plus
      // stored base_role). The plaintext token is generated here, returned once and
      // never stored: Core keeps the one-way SHA-256 digest only.
      if (request.method === "POST" && url.pathname === "/api/root/r2-logs/ai-grant") {
        const operator = await requireUser(request, env, ["ROOT"]);
        if (operator.base_role !== "ROOT") return json({ error: "ROOT_REQUIRED" }, 403);
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        const days = Number(body.expires_in_days);
        const tokenBytes = new Uint8Array(32); crypto.getRandomValues(tokenBytes);
        const token = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, "0")).join("");
        const grantId = crypto.randomUUID();
        if (!Number.isFinite(days) || days < 1 || days > 30) return json({ error: "INVALID_AI_GRANT" }, 400);
        const expiresAt = new Date(Date.now() + Math.round(days * 86_400_000)).toISOString();
        const created = await coreStatusJson(env, "/runtime-logs/root-r2/ai-grant", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grant_id: grantId, label: body.label, grant_mode: body.grant_mode, sources: body.sources,
            data_from: body.data_from, data_to: body.data_to,
            max_records: body.max_records, max_downloads: body.max_downloads,
            expires_at: expiresAt, actor_id: operator.user_id, token_sha256: await r2LogTokenHash(token),
          }),
        });
        if (created.status !== 201) return json(created.payload, created.status);
        return json({ ...created.payload, token, token_header: "x-supra-ai-log-token", token_once: true }, 201);
      }

      if (request.method === "GET" && url.pathname === "/api/root/r2-logs/ai-grants") {
        const operator = await requireUser(request, env, ["ROOT"]);
        if (operator.base_role !== "ROOT") return json({ error: "ROOT_REQUIRED" }, 403);
        const listed = await coreStatusJson(env, "/runtime-logs/root-r2/ai-grants");
        return json(listed.payload, listed.status);
      }

      if (request.method === "POST" && /^\/api\/root\/r2-logs\/ai-grant\/[A-Za-z0-9-]{8,128}\/(revoke|rotate)$/.test(url.pathname)) {
        const operator = await requireUser(request, env, ["ROOT"]);
        if (operator.base_role !== "ROOT") return json({ error: "ROOT_REQUIRED" }, 403);
        const parts = url.pathname.split("/"); const action = parts[parts.length - 1];
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        if (action === "revoke") {
          const result = await coreStatusJson(env, url.pathname.replace("/api/root/r2-logs", "/runtime-logs/root-r2"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ actor_id: operator.user_id, reason: String(body.reason || "ROOT_REVOKED") }),
          });
          return json(result.payload, result.status);
        }
        const tokenBytes = new Uint8Array(32); crypto.getRandomValues(tokenBytes);
        const token = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, "0")).join("");
        const days = Number(body.expires_in_days ?? 7);
        if (!Number.isFinite(days) || days < 1 || days > 30) return json({ error: "INVALID_AI_GRANT" }, 400);
        const rotated = await coreStatusJson(env, url.pathname.replace("/api/root/r2-logs", "/runtime-logs/root-r2"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ actor_id: operator.user_id, token_sha256: await r2LogTokenHash(token), expires_at: new Date(Date.now() + Math.round(days * 86_400_000)).toISOString() }),
        });
        if (rotated.status !== 200) return json(rotated.payload, rotated.status);
        return json({ ...rotated.payload, token, token_header: "x-supra-ai-log-token", token_once: true });
      }

      // AI reads never pass through the ROOT session capability: they authenticate
      // with their own token and Core enforces grant_mode, source, window and budget.
      if (request.method === "GET" && url.pathname === "/api/ai/r2-logs/bounds") {
        const token = aiLogToken(request);
        if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "AI_LOG_TOKEN_REQUIRED" }, 401);
        const query: Record<string, string> = {};
        for (const key of ["source", "severity", "device_alias", "app_version", "shift_code", "as_of"]) {
          const value = url.searchParams.get(key); if (value) query[key] = value;
        }
        const granted = await coreStatusJson(env, "/runtime-logs/root-r2/ai-bounds", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...query, token_sha256: await r2LogTokenHash(token) }),
        });
        if (granted.status !== 200) return json(granted.payload, granted.status);
        const grantId = String(granted.payload.grant_id || "");
        await auditRootR2Log(env, { capability_id: grantId, actor_id: grantId }, "LIST", crypto.randomUUID(), JSON.stringify({ bounds: true, ...query }), 0, 0).catch(() => undefined);
        return json(granted.payload);
      }

      if (request.method === "GET" && url.pathname === "/api/ai/r2-logs") {
        const token = aiLogToken(request);
        if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "AI_LOG_TOKEN_REQUIRED" }, 401);
        const query: Record<string, string> = {};
        for (const key of ["from", "to", "source", "severity", "device_alias", "app_version", "shift_code", "cursor", "limit", "as_of"]) {
          const value = url.searchParams.get(key); if (value) query[key] = value;
        }
        const granted = await coreStatusJson(env, "/runtime-logs/root-r2/ai-read", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...query, token_sha256: await r2LogTokenHash(token) }),
        });
        if (granted.status !== 200) return json(granted.payload, granted.status);
        const records = Array.isArray(granted.payload.records) ? granted.payload.records as Record<string, unknown>[] : [];
        const bytes = records.reduce((sum, row) => sum + Number(row.content_size_bytes || 0), 0);
        const grantId = String(granted.payload.grant_id || "");
        await auditRootR2Log(env, { capability_id: grantId, actor_id: grantId }, "LIST", crypto.randomUUID(), JSON.stringify(query), records.length, bytes).catch(() => undefined);
        const { records: _records, ...scope } = granted.payload;
        return json({ ...scope, records: records.map(r2LogPublicRecord), cursor: granted.payload.cursor || null });
      }

      if (request.method === "GET" && /^\/api\/ai\/r2-logs\/local_[a-f0-9]{32}$/.test(url.pathname)) {
        const token = aiLogToken(request);
        if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "AI_LOG_TOKEN_REQUIRED" }, 401);
        const recordId = url.pathname.split("/").pop() || "";
        const granted = await coreStatusJson(env, "/runtime-logs/root-r2/ai-record", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ token_sha256: await r2LogTokenHash(token), record_id: recordId }),
        });
        if (granted.status !== 200) return json(granted.payload, granted.status);
        const record = (granted.payload.record || {}) as Record<string, unknown>;
        try {
          const bytes = await r2LogObjectBody(env, record);
          const grantId = String(granted.payload.grant_id || "");
          await auditRootR2Log(env, { capability_id: grantId, actor_id: grantId }, "READ", crypto.randomUUID(), recordId, 1, bytes.byteLength).catch(() => undefined);
          return new Response(bytes.buffer as ArrayBuffer, {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "x-supra-effective-time-source": String(record.effective_time_source || "GENERATED_AT"),
              ...(record.effective_at ? { "x-supra-effective-at": String(record.effective_at) } : {}),
            },
          });
        } catch (error) { return json({ error: error instanceof Error ? error.message : "R2_LOG_READ_FAILED" }, 502); }
      }

      if (request.method === "POST" && url.pathname === "/api/ai/r2-logs/export") {
        const token = aiLogToken(request);
        if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "AI_LOG_TOKEN_REQUIRED" }, 401);
        const tokenHash = await r2LogTokenHash(token);
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        const from = String(body.from || ""); const to = String(body.to || "");
        const source = String(body.source || "").trim().toUpperCase();
        const severity = String(body.severity || "").trim().toUpperCase();
        const deviceAlias = String(body.device_alias || "").trim();
        const appVersion = String(body.app_version || "").trim();
        const shiftCode = String(body.shift_code || "").trim();
        const incomingCursor = String(body.cursor || "").trim();
        const asOf = String(body.as_of || "").trim();
        if (!from || !to || incomingCursor.length > 160) return json({ error: "INVALID_R2_EXPORT_QUERY" }, 400);
        const records: Record<string, unknown>[] = [];
        let cursor = incomingCursor;
        let nextCursor: string | null = null;
        let maxRecords: number | null = null;
        let usedRecords = 0;
        let snapshotAt = asOf;
        let anomalousTimeCount = 0;
        for (let pageNo = 0; records.length < ROOT_LOG_LIMITS.maxRecords; pageNo += 1) {
          if (maxRecords !== null && maxRecords > 0 && usedRecords >= maxRecords) {
            return json({ error: "AI_GRANT_BUDGET_EXHAUSTED", used_records: usedRecords, max_records: maxRecords }, 403);
          }
          const remainingCap = ROOT_LOG_LIMITS.maxRecords - records.length;
          const remainingBudget = maxRecords !== null && maxRecords > 0 ? maxRecords - usedRecords : remainingCap;
          const pageLimit = Math.min(200, remainingCap, remainingBudget);
          const pageQuery: Record<string, string> = { from, to, limit: String(pageLimit) };
          if (source) pageQuery.source = source;
          if (severity) pageQuery.severity = severity;
          if (deviceAlias) pageQuery.device_alias = deviceAlias;
          if (appVersion) pageQuery.app_version = appVersion;
          if (shiftCode) pageQuery.shift_code = shiftCode;
          if (snapshotAt) pageQuery.as_of = snapshotAt;
          if (cursor) pageQuery.cursor = cursor;
          let page = await coreStatusJson(env, "/runtime-logs/root-r2/ai-read", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...pageQuery, token_sha256: tokenHash }),
          });
          // A scoped grant can legitimately allow fewer than one full page.
          if (page.status === 403 && page.payload.error === "AI_GRANT_BUDGET_EXHAUSTED" && pageNo === 0 && !records.length) {
            const retryLimit = Number(page.payload.max_records || 0) - Number(page.payload.used_records || 0);
            if (Number.isInteger(retryLimit) && retryLimit > 0 && retryLimit < pageLimit) {
              page = await coreStatusJson(env, "/runtime-logs/root-r2/ai-read", {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ ...pageQuery, limit: String(Math.min(200, retryLimit)), token_sha256: tokenHash }),
              });
            }
          }
          if (page.status !== 200) return json(page.payload, page.status);
          const pageRecords = Array.isArray(page.payload.records) ? page.payload.records as Record<string, unknown>[] : [];
          records.push(...pageRecords);
          if (!snapshotAt && typeof page.payload.snapshot_at === "string") snapshotAt = page.payload.snapshot_at;
          anomalousTimeCount = Math.max(anomalousTimeCount, Number(page.payload.anomalous_time_count || 0));
          maxRecords = page.payload.max_records === null || page.payload.max_records === undefined ? null : Number(page.payload.max_records);
          usedRecords = Number(page.payload.used_records || 0);
          const next = String(page.payload.cursor || "");
          if (!next) { cursor = ""; break; }
          cursor = next;
          if (maxRecords !== null && maxRecords > 0 && usedRecords >= maxRecords) {
            return json({ error: "AI_GRANT_BUDGET_EXHAUSTED", used_records: usedRecords, max_records: maxRecords }, 403);
          }
          if (records.length >= ROOT_LOG_LIMITS.maxRecords) { nextCursor = cursor; break; }
        }
        const chunks: Record<string, unknown>[][] = []; let chunk: Record<string, unknown>[] = []; let chunkBytes = 0; let total = 0;
        const included: Record<string, unknown>[] = [];
        for (const record of records) {
          const bytes = await r2LogObjectBody(env, record);
          if (total + bytes.byteLength > ROOT_LOG_LIMITS.maxExportBytes) {
            if (!included.length) return json({ error: "EXPORT_BYTE_LIMIT" }, 409);
            nextCursor = r2LogKeysetCursor(included[included.length - 1]);
            break;
          }
          if (chunk.length && chunkBytes + bytes.byteLength > ROOT_LOG_LIMITS.maxChunkBytes) { chunks.push(chunk); chunk = []; chunkBytes = 0; }
          chunk.push(record); included.push(record); chunkBytes += bytes.byteLength; total += bytes.byteLength;
        }
        if (chunk.length) chunks.push(chunk);
        const exportId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + ROOT_LOG_LIMITS.maxCapabilityTtlMs).toISOString();
        const fallbackReceivedAtCount = included.filter((r) => r.effective_time_source === "RECEIVED_AT_FALLBACK").length;
        const manifest = {
          version: 2, export_id: exportId, generated_at: new Date().toISOString(), timezone: "Asia/Ho_Chi_Minh",
          effective_time_rule: "GENERATED_AT_FALLBACK_RECEIVED_AT_VN",
          query: { from, to, source, severity, device_alias: deviceAlias, app_version: appVersion, shift_code: shiftCode, cursor: incomingCursor, as_of: snapshotAt },
          snapshot_at: snapshotAt, fallback_received_at_count: fallbackReceivedAtCount, anomalous_time_count: anomalousTimeCount,
          expires_at: expiresAt, selected_records: included.map(r2LogPublicRecord), chunk_count: chunks.length, content_bytes: total,
          complete: nextCursor === null, next_cursor: nextCursor, failures: [] as string[],
        };
        const created = await coreStatusJson(env, "/runtime-logs/root-r2/ai-export", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ token_sha256: tokenHash, export_id: exportId, from, to, source, expires_at: expiresAt, manifest, chunks }),
        });
        if (created.status !== 201) return json(created.payload, created.status);
        const grantId = String(created.payload.grant_id || exportId);
        await auditRootR2Log(env, { capability_id: grantId, actor_id: grantId }, "EXPORT", exportId, JSON.stringify({ from, to, source, as_of: snapshotAt, cursor: incomingCursor }), included.length, total).catch(() => undefined);
        return json({ ...manifest, manifest_url: "/api/ai/r2-logs/export/" + exportId, chunk_url_template: "/api/ai/r2-logs/export/" + exportId + "/chunk/{index}" }, 201);
      }

      if (request.method === "GET" && /^\/api\/ai\/r2-logs\/export\/[A-Za-z0-9-]{8,128}(?:\/chunk\/\d+)?$/.test(url.pathname)) {
        const token = aiLogToken(request);
        if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "AI_LOG_TOKEN_REQUIRED" }, 401);
        const path = url.pathname.replace("/api/ai/r2-logs/export", "/runtime-logs/root-r2/ai-export");
        const response = await coreStub(env).fetch("https://inventory-core.internal" + path + "?token_sha256=" + encodeURIComponent(await r2LogTokenHash(token)));
        const payload = await response.json().catch(() => ({})) as { records?: Record<string, unknown>[] } & Record<string, unknown>;
        if (!response.ok) return json(payload, response.status);
        if (!url.pathname.includes("/chunk/")) return json(payload);
        const records = Array.isArray(payload.records) ? payload.records : [];
        const output = [];
        for (const record of records) output.push({ id: record.id, body: new TextDecoder().decode(await r2LogObjectBody(env, record)) });
        return json({ records: output });
      }


      // This write authority is deliberately separate from r2-logs:read. A ROOT
      // operator must prove current authentication before receiving its short-lived cap.
      if (request.method === "POST" && url.pathname === "/api/root/r2-log-migration/runs") {
        const operator = await requireUser(request, env, ["ROOT"]);
        if (operator.base_role !== "ROOT" || !operator.firebase_uid) return json({ error: "ROOT_REQUIRED" }, 403);
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        const proofText = String(body.current_authentication_proof || "");
        if (!proofText || proofText.length > 128) return json({ error: "CURRENT_AUTHENTICATION_REQUIRED" }, 403);
        const proof = await verifyCurrentAuthenticationProof(env, operator, proofText);
        if (!proof.valid) return json({ error: "CURRENT_AUTHENTICATION_INVALID" }, 403);
        const tokenBytes = new Uint8Array(32); crypto.getRandomValues(tokenBytes);
        const capability = Array.from(tokenBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
        try {
          const run = await migrationCoreJson(env, "/runtime-logs/r2-migration/runs", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...body, actor_id: operator.user_id, actor_uid: operator.firebase_uid, capability_sha256: await r2LogTokenHash(capability) }),
          });
          if (run.status !== 201) return json(run.payload, run.status);
          return json({ ...run.payload, capability, scope: "r2-logs:migrate" }, 201);
        } catch { return json({ error: "R2_MIGRATION_PREPARE_FAILED" }, 503); }
      }

      if (/^\/api\/root\/r2-log-migration\/runs\/[a-f0-9-]{36}$/.test(url.pathname) && request.method === "GET") {
        const operator = await requireUser(request, env, ["ROOT"]);
        const capability = r2LogCapabilityToken(request);
        if (operator.base_role !== "ROOT" || !operator.firebase_uid || !capability || capability.length > 8192) return json({ error: "R2_MIGRATION_CAPABILITY_REQUIRED" }, 403);
        try {
          const runId = url.pathname.split("/").pop() || "";
          const run = await migrationCoreJson(env, `/runtime-logs/r2-migration/runs/${encodeURIComponent(runId)}?actor_id=${encodeURIComponent(operator.user_id)}&actor_uid=${encodeURIComponent(operator.firebase_uid)}&capability_sha256=${encodeURIComponent(await r2LogTokenHash(capability))}`);
          return json(run.payload, run.status);
        } catch { return json({ error: "R2_MIGRATION_STATUS_FAILED" }, 503); }
      }

      if (/^\/api\/root\/r2-log-migration\/runs\/[a-f0-9-]{36}\/execute$/.test(url.pathname) && request.method === "POST") {
        const operator = await requireUser(request, env, ["ROOT"]);
        const capability = r2LogCapabilityToken(request);
        if (operator.base_role !== "ROOT" || !operator.firebase_uid || !capability || capability.length > 8192) return json({ error: "R2_MIGRATION_CAPABILITY_REQUIRED" }, 403);
        const body = await request.json().catch(() => ({})) as Record<string, unknown>;
        try {
          const runId = url.pathname.split("/")[5];
          const run = await migrationCoreJson(env, `/runtime-logs/r2-migration/runs/${encodeURIComponent(runId)}/execute`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ actor_id: operator.user_id, actor_uid: operator.firebase_uid, capability_sha256: await r2LogTokenHash(capability), max_steps: body.max_steps }),
          });
          return json(run.payload, run.status);
        } catch { return json({ error: "R2_MIGRATION_EXECUTE_FAILED" }, 503); }
      }

      if (/^\/api\/root\/r2-log-migration\/runs\/[a-f0-9-]{36}\/revoke$/.test(url.pathname) && request.method === "POST") {
        const operator = await requireUser(request, env, ["ROOT"]);
        const capability = r2LogCapabilityToken(request);
        if (operator.base_role !== "ROOT" || !operator.firebase_uid || !capability || capability.length > 8192) return json({ error: "R2_MIGRATION_CAPABILITY_REQUIRED" }, 403);
        try {
          const runId = url.pathname.split("/")[5];
          const run = await migrationCoreJson(env, `/runtime-logs/r2-migration/runs/${encodeURIComponent(runId)}/revoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor_id: operator.user_id, actor_uid: operator.firebase_uid, capability_sha256: await r2LogTokenHash(capability) }) });
          return json(run.payload, run.status);
        } catch { return json({ error: "R2_MIGRATION_REVOKE_FAILED" }, 503); }
      }

      if (request.method === "GET" && url.pathname === "/api/root/r2-logs/bounds") {
        try {
          // Bounds are a read of the same ROOT-only archive, resolved through the
          // Core index; the UI uses earliest/latest and snapshot_at to freeze a pass.
          const capability = await validateRootR2Capability(env, request);
          const bounds = await coreJson<{ earliest: string | null; latest: string | null; snapshot_at?: string; anomalous_time_count?: number }>(env, "/runtime-logs/root-r2/bounds" + url.search);
          await auditRootR2Log(env, capability, "LIST", crypto.randomUUID(), url.search, 0, 0);
          return json({
            earliest: bounds.earliest || null,
            latest: bounds.latest || null,
            snapshot_at: bounds.snapshot_at || new Date().toISOString(),
            anomalous_time_count: Number(bounds.anomalous_time_count || 0),
          });
        } catch (error) { if (error instanceof Response) return error; return json({ error: "R2_LOG_BOUNDS_FAILED" }, 502); }
      }

      if (request.method === "GET" && url.pathname === "/api/root/r2-logs") {
        try {
          const capability = await validateRootR2Capability(env, request); const query = url.search;
          const page = await coreJson<{ records: Record<string, unknown>[]; cursor: string | null; snapshot_at?: string; anomalous_time_count?: number }>(env, "/runtime-logs/root-r2/records" + query);
          const records = Array.isArray(page.records) ? page.records : []; const bytes = records.reduce((sum, row) => sum + Number(row.content_size_bytes || 0), 0);
          await auditRootR2Log(env, capability, "LIST", crypto.randomUUID(), query, records.length, bytes);
          return json({
            records: records.map(r2LogPublicRecord),
            cursor: page.cursor || null,
            snapshot_at: page.snapshot_at || new Date().toISOString(),
            anomalous_time_count: Number(page.anomalous_time_count || 0),
          });
        } catch (error) { if (error instanceof Response) return error; return json({ error: "R2_LOG_LIST_FAILED" }, 502); }
      }

      if (request.method === "GET" && /^\/api\/root\/r2-logs\/local_[a-f0-9]{32}$/.test(url.pathname)) {
        try {
          const capability = await validateRootR2Capability(env, request); const recordId = url.pathname.split("/").pop() || "";
          const lookup = await coreJson<{ record: Record<string, unknown> }>(env, "/runtime-logs/root-r2/records/" + encodeURIComponent(recordId)); const body = await r2LogObjectBody(env, lookup.record);
          await auditRootR2Log(env, capability, "READ", crypto.randomUUID(), recordId, 1, body.byteLength);
          return new Response(body.buffer as ArrayBuffer, {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "x-supra-effective-time-source": String(lookup.record?.effective_time_source || "GENERATED_AT"),
              ...(lookup.record?.effective_at ? { "x-supra-effective-at": String(lookup.record.effective_at) } : {}),
            },
          });
        } catch (error) { if (error instanceof Response) return error; return json({ error: error instanceof Error ? error.message : "R2_LOG_READ_FAILED" }, 502); }
      }

      if (request.method === "POST" && url.pathname === "/api/root/r2-logs/export") {
        try {
          const capability = await validateRootR2Capability(env, request);
          const body = await request.json().catch(() => ({})) as Record<string, unknown>;
          const from = String(body.from || "");
          const to = String(body.to || "");
          const source = String(body.source || "").trim().toUpperCase();
          const severity = String(body.severity || "").trim().toUpperCase();
          const deviceAlias = String(body.device_alias || "").trim();
          const appVersion = String(body.app_version || "").trim();
          const shiftCode = String(body.shift_code || "").trim();
          const incomingCursor = String(body.cursor || "").trim();
          const incomingAsOf = String(body.as_of || "").trim();
          if (incomingCursor.length > 160) return json({ error: "INVALID_R2_EXPORT_QUERY" }, 400);
          if (!from || !to) return json({ error: "INVALID_R2_EXPORT_QUERY" }, 400);
          const records: Record<string, unknown>[] = [];
          let cursor = incomingCursor;
          let snapshotAt = incomingAsOf;
          let anomalousTimeCount = 0;
          let nextCursor: string | null = null;
          for (let pageNo = 0; records.length < ROOT_LOG_LIMITS.maxRecords; pageNo += 1) {
            if (pageNo >= 200) throw new Error("EXPORT_RECORD_LIMIT");
            const remaining = ROOT_LOG_LIMITS.maxRecords - records.length;
            const params = new URLSearchParams({ from, to, limit: String(Math.min(200, remaining)) });
            if (source) params.set("source", source);
            if (severity) params.set("severity", severity);
            if (deviceAlias) params.set("device_alias", deviceAlias);
            if (appVersion) params.set("app_version", appVersion);
            if (shiftCode) params.set("shift_code", shiftCode);
            if (snapshotAt) params.set("as_of", snapshotAt);
            if (cursor) params.set("cursor", cursor);
            const page = await coreJson<{ records: Record<string, unknown>[]; cursor: string | null; snapshot_at?: string; anomalous_time_count?: number }>(env, "/runtime-logs/root-r2/records?" + params.toString());
            const pageRecords = Array.isArray(page.records) ? page.records : [];
            if (!snapshotAt && typeof page.snapshot_at === "string") snapshotAt = page.snapshot_at;
            anomalousTimeCount = Math.max(anomalousTimeCount, Number(page.anomalous_time_count || 0));
            records.push(...pageRecords);
            if (records.length > ROOT_LOG_LIMITS.maxRecords) throw new Error("EXPORT_RECORD_LIMIT");
            if (!page.cursor) { cursor = ""; break; }
            cursor = String(page.cursor);
            if (records.length >= ROOT_LOG_LIMITS.maxRecords) { nextCursor = cursor; break; }
          }
          const chunks: Record<string, unknown>[][] = [];
          let chunk: Record<string, unknown>[] = [];
          let chunkBytes = 0;
          let total = 0;
          const included: Record<string, unknown>[] = [];
          // Verify every object now, but persist only Core-owned metadata. Chunk reads resolve
          // again after revocation checks, so this never builds an export ZIP or full export in memory.
          for (const record of records) {
            const bytes = await r2LogObjectBody(env, record);
            if (total + bytes.byteLength > ROOT_LOG_LIMITS.maxExportBytes) {
              if (!included.length) throw new Error("EXPORT_BYTE_LIMIT");
              nextCursor = r2LogKeysetCursor(included[included.length - 1]);
              break;
            }
            if (chunk.length && chunkBytes + bytes.byteLength > ROOT_LOG_LIMITS.maxChunkBytes) { chunks.push(chunk); chunk = []; chunkBytes = 0; }
            chunk.push(record); included.push(record); chunkBytes += bytes.byteLength; total += bytes.byteLength;
          }
          if (chunk.length) chunks.push(chunk);
          const exportId = crypto.randomUUID();
          const expiresAt = new Date(Date.now() + ROOT_LOG_LIMITS.maxCapabilityTtlMs).toISOString();
          const fallbackReceivedAtCount = included.filter((r) => r.effective_time_source === "RECEIVED_AT_FALLBACK").length;
          const manifest = { version: 2, export_id: exportId, generated_at: new Date().toISOString(), timezone: "Asia/Ho_Chi_Minh", effective_time_rule: "GENERATED_AT_FALLBACK_RECEIVED_AT_VN", query: { from, to, source, severity, device_alias: deviceAlias, app_version: appVersion, shift_code: shiftCode, cursor: incomingCursor, as_of: snapshotAt }, snapshot_at: snapshotAt, fallback_received_at_count: fallbackReceivedAtCount, anomalous_time_count: anomalousTimeCount, expires_at: expiresAt, selected_records: included.map(r2LogPublicRecord), chunk_count: chunks.length, content_bytes: total, complete: nextCursor === null, next_cursor: nextCursor, failures: [] as string[] };
          await coreJson(env, "/runtime-logs/root-r2/export", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ export_id: exportId, capability_id: capability.capability_id, actor_id: capability.actor_id, expires_at: expiresAt, manifest, chunks }) });
          await auditRootR2Log(env, capability, "EXPORT", exportId, JSON.stringify({ from, to, source, severity, device_alias: deviceAlias, app_version: appVersion, shift_code: shiftCode, cursor: incomingCursor, as_of: snapshotAt }), included.length, total);
          return json({ ...manifest, manifest_url: "/api/root/r2-logs/export/" + exportId, chunk_url_template: "/api/root/r2-logs/export/" + exportId + "/chunk/{index}" }, 201);
        } catch (error) { if (error instanceof Response) return error; return json({ error: error instanceof Error ? error.message : "R2_EXPORT_FAILED" }, 502); }
      }

      if (request.method === "GET" && /^\/api\/root\/r2-logs\/export\/[A-Za-z0-9-]{8,128}(?:\/chunk\/\d+)?$/.test(url.pathname)) {
        try { const capability = await validateRootR2Capability(env, request); const path = url.pathname.replace("/api/root/r2-logs", "/runtime-logs/root-r2"); const response = await coreStub(env).fetch("https://inventory-core.internal" + path + "?capability_id=" + encodeURIComponent(capability.capability_id) + "&actor_id=" + encodeURIComponent(capability.actor_id)); if (!response.ok) return new Response(response.body, { status: response.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }); const payload = await response.json() as { records?: Record<string, unknown>[] }; if (!url.pathname.includes("/chunk/")) return json(payload); const records = Array.isArray(payload.records) ? payload.records : []; const output = []; for (const record of records) output.push({ id: record.id, body: new TextDecoder().decode(await r2LogObjectBody(env, record)) }); return json({ records: output }); } catch (error) { if (error instanceof Response) return error; return json({ error: error instanceof Error ? error.message : "R2_EXPORT_READ_FAILED" }, 502); }
      }

      if (request.method === "POST" && /^\/api\/root\/r2-logs\/export\/[A-Za-z0-9-]{8,128}\/revoke$/.test(url.pathname)) {
        try { const capability = await validateRootR2Capability(env, request); const body = await request.json().catch(() => ({})) as { reason?: unknown }; const reason = String(body.reason || "").trim(); const exportId = url.pathname.split("/")[5]; if (!reason || reason.length > 240) return json({ error: "INVALID_R2_REVOKE" }, 400); const result = await coreJson<{ revoked: boolean }>(env, "/runtime-logs/root-r2/export/" + encodeURIComponent(exportId) + "/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actor_id: capability.actor_id, reason }) }); await auditRootR2Log(env, capability, "REVOKE", exportId, "", 0, 0); return json(result); } catch (error) { if (error instanceof Response) return error; return json({ error: "R2_EXPORT_REVOKE_FAILED" }, 502); }
      }

      if (request.method === "GET" && url.pathname === "/api/admin/logs") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        try {
          return json(await listRuntimeLogs(
            env,
            url.searchParams.get("source") || "WEB",
            Number(url.searchParams.get("limit") || 50),
            Number(url.searchParams.get("days") || 30),
            String(url.searchParams.get("page_token") || ""),
            String(url.searchParams.get("from") || ""),
            String(url.searchParams.get("to") || ""),
          ));
        } catch (error) {
          return json({ error: "LOG_LIST_FAILED", message: error instanceof Error ? error.message : "log_list_failed" }, 502);
        }
      }
      if (request.method === "GET" && url.pathname === "/api/admin/logs/file") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        try {
          return json(await readRuntimeLog(env, String(url.searchParams.get("file_id") || "")));
        } catch (error) {
          return json({ error: "LOG_READ_FAILED", message: error instanceof Error ? error.message : "log_read_failed" }, 502);
        }
      }

      if (request.method === "GET" && url.pathname === "/api/admin/archive/status") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        return archiveStatus(env);
      }
      if (request.method === "POST" && url.pathname === "/api/admin/archive/run") {
        await requireUser(request, env, ["ROOT"]);
        try { return json(await runArchive(env)); }
        catch (error) { return json({ error: "ARCHIVE_RUN_FAILED", message: error instanceof Error ? error.message : "archive_failed" }, 502); }
      }

      if (request.method === "GET" && url.pathname === "/api/admin/hr-sync/event-state") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        return json(await readHrEventState(env));
      }
      if (request.method === "POST" && url.pathname === "/api/admin/hr-sync/recheck") {
        await requireUser(request, env, ["ADMIN", "ROOT"]);
        try {
          const state = await processHrSnapshot(env, "WEB_RECHECK");
          return json({ status: String(state.status || "NO_CHANGE"), state });
        } catch (error) {
          return json({
            error: "HR_SYNC_RECHECK_FAILED",
            message: error instanceof Error ? error.message : "Không kiểm tra lại được nguồn nhân sự.",
          }, 500);
        }
      }
      if (request.method === "POST" && url.pathname === "/api/admin/hr-sync/confirm") {
        const user = await requireUser(request, env, ["ADMIN", "ROOT"]);
        let body: { fingerprint?: string } = {};
        try { body = (await request.json()) as { fingerprint?: string }; }
        catch { return json({ error: "INVALID_JSON" }, 400); }
        const fingerprint = String(body.fingerprint || "").trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(fingerprint)) return json({ error: "INVALID_HR_SOURCE_FINGERPRINT" }, 400);
        try {
          const result = await confirmHrPending(env, {
            user_id: user.user_id,
            employee_code: user.employee_code,
            display_name: user.display_name,
            role: user.role === "ROOT" ? "ROOT" : "ADMIN",
            base_role: user.base_role === "ROOT" ? "ROOT" : "ADMIN",
          }, fingerprint);
          const status = result.status === "NO_MATCHING_PENDING_SNAPSHOT" ? 409 :
            result.status === "STALE_SNAPSHOT_RECOMPUTED" ? 409 :
            result.status === "SOURCE_BLOCKED" ? 409 : 200;
          return json(result, status);
        } catch (error) {
          return json({
            error: "HR_SYNC_CONFIRM_FAILED",
            message: error instanceof Error ? error.message : "Không xác nhận được đồng bộ nhân sự.",
          }, 500);
        }
      }

      if (request.method === "GET" && url.pathname === "/api/admin/hr-source") {
        await requireUser(request, env, ["ADMIN", "PICKPACK_ADMIN", "ROOT"]);
        return coreStub(env).fetch("https://inventory-core.internal/config/hr-source");
      }
      if (request.method === "PUT" && url.pathname === "/api/admin/hr-source") {
        const user = await requireUser(request, env, ["ADMIN", "ROOT"]);
        if (!env.GOOGLE_RUNTIME_SA_JSON) return json({ error: "GOOGLE_RUNTIME_NOT_CONFIGURED" }, 503);
        const body = (await request.json()) as { sheet_url?: string; tab_name?: string; employee_code_header?: string; full_name_header?: string; contractor_header?: string };
        try {
          const validated = await validateHrSheetSource(env.GOOGLE_RUNTIME_SA_JSON, {
            sheet_url: String(body.sheet_url || ""),
            tab_name: String(body.tab_name || ""),
            employee_code_header: String(body.employee_code_header || ""),
            full_name_header: String(body.full_name_header || ""),
            contractor_header: String(body.contractor_header || ""),
          });
          await coreJson(env, "/config/hr-source", {
            method: "PUT", headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...validated, updated_by: user.user_id }),
          });
          ctx.waitUntil(ensureHrDriveWatch(env, true).catch((error) =>
            console.error("hr_drive_watch_refresh_failed", error instanceof Error ? error.message : "unknown")));
          return json({ status: "saved", source: validated });
        } catch (error) {
          return json({ error: "HR_SOURCE_INVALID", message: error instanceof Error ? error.message : "HR source validation failed" }, 400);
        }
      }

      const launcherPasswordResponse = await handleLauncherPasswordApi(request, env);
      if (launcherPasswordResponse) return launcherPasswordResponse;

      // PDA Manager has its own narrow authenticated boundary. Never reuse
      // Web interactive sessions or forward caller-provided actor headers.
      const pdamAuth = /^\/api\/pda-manager\/auth\/(login|code|resend|logout|restore|forget|totp-begin|totp-confirm|totp-login|business-proof|condition-update)$/.exec(url.pathname);
      const pdamEligible=(user:InternalUser|null|undefined):user is InternalUser=>pdaManagerRoleAllowed(user);
      if(pdamAuth){
        if(request.method!=="POST")return json({error:"METHOD_NOT_ALLOWED"},405);
        if(pdamAuth[1]==="restore"||pdamAuth[1]==="forget"){
          const token=readBearerToken(request)||"";
          if(!/^[a-f0-9]{64}$/.test(token))return json({error:"PDA_MANAGER_AUTH_REQUIRED"},401);
          const internal=(op:string,actor="")=>coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/"+op,{method:"POST",headers:{"content-type":"application/json","x-pdam-actor":actor},body:JSON.stringify({token})});
          if(pdamAuth[1]==="forget")return internal("forget");
          const checked=await internal("restore-check");if(!checked.ok)return checked;
          const {actor}=await checked.json() as {actor:string};
          const user=await getUserById(env,actor);if(!pdamEligible(user))return json({error:"PDA_MANAGER_OPERATOR_REQUIRED"},403);
          return internal("restore",user.user_id);
        }
        if(pdamAuth[1]==="logout"){
          const token=readBearerToken(request)||"";
          return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/revoke",{
            method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token})});
        }
        if(pdamAuth[1]==="totp-confirm"||pdamAuth[1]==="business-proof"||pdamAuth[1]==="condition-update"){
          const token=readBearerToken(request)||"";
          if(!/^[a-f0-9]{64}$/.test(token))return json({error:"PDA_MANAGER_AUTH_REQUIRED"},401);
          const checked=await coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/check",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token})});
          if(!checked.ok)return checked;
          const {actor}=await checked.json() as {actor:string};
          const operator=await getUserById(env,actor);
          if(!pdamEligible(operator))return json({error:"PDA_MANAGER_OPERATOR_REQUIRED"},403);
          if(pdamAuth[1]==="business-proof"&&privilegedLoginName(operator)!=="tamnv2")return json({error:"OWNER_REQUIRED"},403);
          const data=await request.json().catch(()=>null) as {code?:unknown;device_key?:unknown;serial?:unknown;broken?:unknown;damaged?:unknown;condition?:unknown;condition_state?:unknown;expected_revision?:unknown}|null;
          if(!data||typeof data.code!=="string"||!/^\d{6}$/.test(data.code))return json({error:"INVALID_CREDENTIALS"},401);
          return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/"+pdamAuth[1],{method:"POST",headers:{"content-type":"application/json","x-pdam-actor":operator.user_id},body:JSON.stringify({token,code:data.code,...(pdamAuth[1]==="condition-update"?{device_key:data.device_key,serial:data.serial,broken:data.broken,damaged:data.damaged,condition:data.condition,condition_state:data.condition_state,expected_revision:data.expected_revision}:{})})});
        }
        if(pdamAuth[1]==="code"||pdamAuth[1]==="resend"){
          // Launcher Manager v1.0.14 asks for the one-time email code before
          // it has a bearer token. Resolve the same Manager login and only
          // disclose generic failures; OTP delivery is itself email-bound.
          let body:{username?:string}={};
          try{body=await request.json() as typeof body;if(!body||typeof body!=="object"||Array.isArray(body))throw Error();}catch{return json({error:"INVALID_JSON"},400);}
          const username=String(body.username||"").trim().toLowerCase();
          if(!/^[a-z0-9._-]{1,64}$/.test(username))return json({error:"INVALID_CREDENTIALS"},401);
          const user=await getUserByManagerLogin(env,username);
          if(!pdamEligible(user))return json({error:"INVALID_CREDENTIALS"},401);
          if(!isPrivilegedOneTimeUser(user))return json({error:"PDA_MANAGER_PASSWORD_REQUIRED"},409);
          try{
            const issued=await sendPrivilegedOneTimeCode(env,user,false);
            return json({status:"code_sent",expires_at:issued.expires_at,correlation_id:issued.correlation_id,delivery:{channel:issued.delivery.channel,status:issued.delivery.status},delivery_status:issued.delivery.status,cooldown_seconds:60,resend:pdamAuth[1]==="resend"},202);
          }catch(error){
            return privilegedAuthErrorResponse(error);
          }
        }
        let body:{username?:string;password?:string;remember?:boolean}={};
        try{body=await request.json() as typeof body;if(!body||typeof body!=="object"||Array.isArray(body))throw Error();}catch{return json({error:"INVALID_JSON"},400);}
        const username=String(body.username||"").trim().toLowerCase();
        if(!/^[a-z0-9._-]{1,64}$/.test(username))return json({error:"INVALID_CREDENTIALS"},401);
        let user=await getUserByManagerLogin(env,username);
        if(!pdamEligible(user))return json({error:"INVALID_CREDENTIALS"},401);
        try{
          if(pdamAuth[1]==="totp-login"){
            const code=String(body.password||"");
            if(!/^\d{6}$/.test(code))return json({error:"INVALID_CREDENTIALS"},401);
            return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/totp-login",{method:"POST",headers:{"content-type":"application/json","x-pdam-actor":user.user_id},body:JSON.stringify({code,remember:body.remember===true})});
          }
          const proof=String(body.password||"");
          if(!proof||proof.length>1024)return json({error:"INVALID_CREDENTIALS"},401);
          if(isPrivilegedOneTimeUser(user)){
            if(!(await verifyPrivilegedProof(env,user,proof,true)).valid)return json({error:"INVALID_CREDENTIALS"},401);
          }else{
            // Match existing Inventory password authority, without consuming an
            // interactive Web/Android/Agent session or issuing a Firebase token.
            user=await ensureFirebasePasswordReady(env,user);
            if(!pdamEligible(user))return json({error:"INVALID_CREDENTIALS"},401);
            const uid=String(user.firebase_uid||"");
            if(!uid)return json({error:"FIREBASE_IDENTITY_NOT_READY"},503);
            const email=effectiveAuthEmail(firebaseUserSpec(user,uid));
            try{
              let credential;
              try{credential=await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY!,email,proof);}
              catch{
                const legacyValid=Boolean(user.password_hash&&user.password_salt&&await verifyPassword(proof,user.password_salt,user.password_hash));
                if(!legacyValid)return json({error:"INVALID_CREDENTIALS"},401);
                await updateFirebaseIdentity(env.GOOGLE_RUNTIME_SA_JSON!,env.FIREBASE_PROJECT_ID,firebaseUserSpec(user,uid),{password:proof});
                credential=await signInWithFirebasePassword(env.FIREBASE_WEB_API_KEY!,email,proof);
              }
              if(credential.localId!==uid)return json({error:"INVALID_CREDENTIALS"},401);
            }catch{return json({error:"INVALID_CREDENTIALS"},401);}
          }
          if(pdamAuth[1]==="totp-begin"){
            const token=readBearerToken(request)||"";
            return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/totp-begin",{method:"POST",headers:{"content-type":"application/json","x-pdam-actor":user.user_id},body:JSON.stringify({token})});
          }
          // Only an independent Manager session is issued; no interactive session is activated.
          // Tag email_otp login sessions so they can NEVER be used as OWNER business proof.
          return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/create",{
            method:"POST",headers:{"content-type":"application/json","x-pdam-actor":user.user_id},body:JSON.stringify({remember:body.remember===true,auth_channel:isPrivilegedOneTimeUser(user)?"email_otp":"password"})});
        }catch(error){return privilegedAuthErrorResponse(error);}
      }
      if(request.method==="POST"&&url.pathname==="/api/pda-manager/runtime-logs"){
        const token=readBearerToken(request)||"";
        if(!/^[a-f0-9]{64}$/.test(token))return json({error:"PDA_MANAGER_AUTH_REQUIRED"},401);
        const raw=await request.text();
        if(raw.length>192_000)return json({error:"PAYLOAD_TOO_LARGE"},413);
        let body:Record<string,unknown>;
        try{body=JSON.parse(raw) as Record<string,unknown>;}catch{return json({error:"INVALID_JSON"},400);}
        if(!body||Array.isArray(body)||String(body.source||"").toUpperCase()!=="MANAGER")return json({error:"INVALID_MANAGER_RUNTIME_LOG"},400);
        const checked=await coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/auth/check",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token})});
        if(!checked.ok)return checked;
        const {actor}=await checked.json() as {actor?:unknown};
        const operator=await getUserById(env,String(actor||""));
        if(!pdamEligible(operator))return json({error:"PDA_MANAGER_OPERATOR_REQUIRED"},403);
        try{return json(await uploadRuntimeLog(env,{user_id:operator.user_id,employee_code:operator.employee_code,display_name:operator.display_name,role:operator.role},body));}
        catch{return json({error:"MANAGER_RUNTIME_LOG_UPLOAD_FAILED"},502);}
      }
      if(url.pathname==="/api/pda-manager/events"||url.pathname==="/api/pda/manager/v1/events"){
        if(request.method!=="GET"||request.headers.get("Upgrade")?.toLowerCase()!=="websocket")return json({error:"WEBSOCKET_REQUIRED"},426);
        const manager=url.pathname==="/api/pda-manager/events",headers=new Headers({"Upgrade":"websocket"});
        if(manager){
          const token=readBearerToken(request)||"";
          if(!/^[a-f0-9]{64}$/.test(token))return json({error:"PDA_MANAGER_AUTH_REQUIRED"},401);
          // P0-2: single DO turn validates bearer session, active role, and upgrades WS.
          headers.set("x-pdam-bearer",token);
        }else{
          const key=request.headers.get("x-pda-device-key")||"",token=request.headers.get("x-pda-device-token")||"";
          if(!/^[a-f0-9]{64}$/.test(key)||! /^[a-f0-9]{64}$/.test(token))return json({error:"DEVICE_CREDENTIAL_REQUIRED"},401);
          headers.set("x-pdam-device",key);headers.set("x-pdam-token",token);
        }
        return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/"+(manager?"admin":"device")+"/events",{method:"GET",headers});
      }
      if(url.pathname==="/api/pda-manager/setup/redeem"||url.pathname==="/api/pda-manager/setup/request"){
        if(request.method!=="POST")return json({error:"METHOD_NOT_ALLOWED"},405);
        const raw=await request.text();
        if(raw.length>4096)return json({error:"PAYLOAD_TOO_LARGE"},413);
        return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/setup/"+(url.pathname.endsWith("/request")?"request":"redeem"),
          {method:"POST",headers:{"content-type":"application/json"},body:raw});
      }
      // BEGIN PDA_SESSION_LINK_QA_ONLY
      // Opt-in isolated test route. No ordinary login, refresh, logout, roles,
      // password, or business API is changed. Missing scope fails closed.
      const pdamQa = /^\/api\/pda\/manager\/v1\/session-link-(prepare|consume|ack|stop|status)$/.exec(url.pathname);
      if(pdamQa){
        if(request.method!=="POST")return json({error:"METHOD_NOT_ALLOWED"},405);
        const key=request.headers.get("x-pda-device-key")||"",token=request.headers.get("x-pda-device-token")||"";
        if(!/^[a-f0-9]{64}$/.test(key)||! /^[a-f0-9]{64}$/.test(token))return json({error:"DEVICE_CREDENTIAL_REQUIRED"},401);
        const rawScope=(env as Env & {PDA_SESSION_LINK_QA_SCOPE_JSON?:string}).PDA_SESSION_LINK_QA_SCOPE_JSON;
        type QaEntry={device_key:string;employee_codes:string[];cert_hash:string};
        let scope:QaEntry|undefined;
        try{
          const entries=JSON.parse(rawScope||"[]") as QaEntry[];
          if(!Array.isArray(entries)||entries.length<1||entries.length>20||
            entries.some(e=>!e||typeof e.device_key!=="string"||! /^[a-f0-9]{64}$/.test(e.device_key)||
              typeof e.cert_hash!=="string"||! /^[a-f0-9]{64}$/.test(e.cert_hash)||
              !Array.isArray(e.employee_codes)||e.employee_codes.length<1||e.employee_codes.length>20||
              e.employee_codes.some(c=>typeof c!=="string"||! /^[A-Za-z0-9_-]{1,64}$/.test(c))||
              new Set(e.employee_codes.map(c=>c.toLowerCase())).size!==e.employee_codes.length)||
            new Set(entries.map(e=>e.device_key)).size!==entries.length)return json({error:"SSO_QA_DISABLED"},403);
          scope=entries.find(e=>e.device_key===key);
        }catch{return json({error:"SSO_QA_DISABLED"},403);}
        if(!scope)return json({error:"SSO_QA_DISABLED"},403);
        if(!env.GOOGLE_RUNTIME_SA_JSON||!env.FIREBASE_PROJECT_ID)return json({error:"AUTH_RUNTIME_NOT_CONFIGURED"},503);
        const reader=request.body?.getReader();
        if(!reader||Number(request.headers.get("content-length")||0)>4096)return json({error:"INVALID_JSON"},400);
        const decoder=new TextDecoder("utf-8",{fatal:true});
        let raw="",length=0;
        try{
          for(;;){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(length>4096){await reader.cancel();return json({error:"PAYLOAD_TOO_LARGE"},413);}raw+=decoder.decode(part.value,{stream:true});}
          raw+=decoder.decode();
        }catch{return json({error:"INVALID_JSON"},400);}
        const headers={"content-type":"application/json","x-pdam-device":key,"x-pdam-token":token,"x-pdam-session-link-qa":JSON.stringify(scope)};
        const callQa=(op:string,body:string)=>coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/device/session-link-"+op,{method:"POST",headers,body});
        const result=await callQa(pdamQa[1],raw);
        if(!result.ok||pdamQa[1]!=="consume")return result;
        const grant=await result.json() as {state:string;grant_id:string;loan_id:string;loan_rev:number;generation:number;user_id:string;firebase_uid:string;employee_code:string;device_id:string;started_at:string};
        const abort=async()=>{try{await callQa("stop",JSON.stringify({grant_id:grant.grant_id,loan_id:grant.loan_id,generation:grant.generation}));}catch{/* durable loan return still revokes the exact generation */}};
        try{
          if(grant.state!=="CLAIMED"||!Number.isSafeInteger(grant.generation)||grant.generation<=0||!grant.firebase_uid||!grant.user_id)throw Error("SSO_INVALID_GRANT");
          const user=await getUserById(env,grant.user_id);
          if(!user||user.status!=="ACTIVE"||user.role!=="PICKER"||user.base_role!=="PICKER"||
            user.firebase_uid!==grant.firebase_uid||!scope.employee_codes.some(c=>c.toLowerCase()===String(user.employee_code||"").toLowerCase())||
            user.android_session_generation!==grant.generation||user.android_session_device_id!==grant.device_id||
            d173PickerShiftIsExpired(user.android_session_started_at,Date.now()))throw Error("SSO_SESSION_CHANGED");
          const custom=await createFirebaseCustomToken(env.GOOGLE_RUNTIME_SA_JSON,grant.firebase_uid,{
            app_role:"PICKER",app_base_role:"PICKER",app_user_id:grant.user_id,employee_code:grant.employee_code,
            app_session_channel:"ANDROID",app_session_generation:grant.generation,
            picker_shift_logout_at_ms:d173PickerShiftLogoutAtMs(user.android_session_started_at)??0,
            pda_session_link_qa:true,
          });
          const current=await callQa("status","{}");
          const view=await current.json() as {state?:string;grant_id?:string;generation?:number};
          if(!current.ok||view.state!=="CLAIMED"||view.grant_id!==grant.grant_id||view.generation!==grant.generation)throw Error("SSO_SESSION_CHANGED");
          // The APK must exchange this token with Firebase and verify /api/auth/me
          // before sending its exact ACK. Do not label token creation as login PASS.
          return json({state:"CLAIMED",grant_id:grant.grant_id,loan_id:grant.loan_id,loan_rev:grant.loan_rev,
            generation:grant.generation,employee_code:grant.employee_code,device_id:grant.device_id,
            firebase_custom_token:custom},200,{"cache-control":"no-store"});
        }catch{await abort();return json({error:"SSO_EXCHANGE_NOT_CONFIRMED"},409,{"cache-control":"no-store"});}
      }
      // END PDA_SESSION_LINK_QA_ONLY
      const pdamAdmin = /^\/api\/agent\/pda-manager\/v1\/(asset\/update|asset\/review-list|otp\/provision|policy\/batch|picker-revoke-outbox|picker-revoke-config|employee|register|enroll|sync|ack|limit|policy|policy-preview|return|resolve-conflict|fleet-key|rotate-fleet-key|setup-ticket|pending-devices|approve-device|reset-device-approval|delete-device|soft-delete|force-return|force-recall|condition-review|manual-assets|add-asset|publish-manual-assets|launcher-handover|launcher-revoke|audit-list|maintenance-request|maintenance-status|timed-lock|locate|notice-send|notice-status|notice-list|notice-revoke|apk-create|apk-upload|apk-dispatch|apk-status|apk-cancel|batch|reassign|sweep|command-send|command-status|multi-device-grant|multi-device-revoke|offline-journal|offline-journal-resolve|shift-preview|shift-change)$/.exec(url.pathname);
      const pdamDevice = /^\/api\/pda\/manager\/v1\/(employee-preview|sync|apps|charge-event|borrow|offline-borrow|return-ack|conflict-ack|local-policy|maintenance-claim|maintenance-result|maintenance-device-status|notice-ack|apk-chunk|apk-result|command-ack|offline-journal|commands|otp-provision|otp-provision-ack|session-bind|shift-select|permission-report)$/.exec(url.pathname);
      if (pdamAdmin || pdamDevice) {
        if(request.method!=="POST")return json({error:"METHOD_NOT_ALLOWED"},405);
        const headers=new Headers({"content-type":"application/json"});
        if(pdamAdmin){
          const token=readBearerToken(request)||"";
          if(!/^[a-f0-9]{64}$/.test(token))return json({error:"PDA_MANAGER_AUTH_REQUIRED"},401);
          // P0-2: single DO turn validates bearer session, role/owner, and executes the admin route.
          headers.set("x-pdam-bearer",token);
        }else{
          const key=request.headers.get("x-pda-device-key")||"";
          const token=request.headers.get("x-pda-device-token")||"";
          if(!/^[a-f0-9]{64}$/.test(key)||! /^[a-f0-9]{64}$/.test(token))return json({error:"DEVICE_CREDENTIAL_REQUIRED"},401);
          headers.set("x-pdam-device",key);
          headers.set("x-pdam-token",token);
        }
        const maximum=262144;
        if(Number(request.headers.get("content-length")||0)>maximum)return json({error:"PAYLOAD_TOO_LARGE"},413);
        const reader=request.body?.getReader();
        if(!reader)return json({error:"INVALID_JSON"},400);
        const decoder=new TextDecoder("utf-8",{fatal:true});
        let length=0,raw="";
        try{
          for(;;){
            const chunk=await reader.read();if(chunk.done)break;
            length+=chunk.value.byteLength;
            if(length>maximum){await reader.cancel();return json({error:"PAYLOAD_TOO_LARGE"},413);}
            raw+=decoder.decode(chunk.value,{stream:true});
          }
          raw+=decoder.decode();
        }catch{return json({error:"INVALID_JSON"},400);}
        const kind=pdamAdmin?"admin":"device";
        const operation=(pdamAdmin||pdamDevice)![1];
        if(pdamAdmin&&operation==="setup-ticket"){
          let b:{serial?:string};
          try{b=JSON.parse(raw) as typeof b;}catch{return json({error:"INVALID_JSON"},400);}
          if(!b||typeof b.serial!=="string")return json({error:"INVALID_SERIAL"},400);
          const ticket=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join("");
          const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ticket))),x=>x.toString(16).padStart(2,"0")).join("");
          const issued=await coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/admin/setup-ticket",
            {method:"POST",headers,body:JSON.stringify({serial:b.serial,ticket_hash:digest})});
          if(!issued.ok)return issued;
          return json({ticket,expires_in:600},200,{"cache-control":"no-store"});
        }
        if(pdamAdmin&&operation==="sync"){
          const otaTarget=await resolveOfficialLauncherOtaTargetWithTimeout(2500);
          headers.set("x-pdam-ota-target",JSON.stringify(otaTarget));
        }
        return coreStub(env).fetch("https://inventory-core.internal/pda-manager/v1/"+kind+"/"+operation,
          {method:"POST",headers,body:raw});
      }

      const pdaRegistryResponse = await handlePdaRegistryApi(request, env);
      if (pdaRegistryResponse) return pdaRegistryResponse;

      const launcherDiagnosticResponse = await handleLauncherDiagnosticLog(request, env);
      if (launcherDiagnosticResponse) return launcherDiagnosticResponse;

      const pdaManagementDiagnosticResponse = await handlePdaManagementDiagnosticLog(request, env);
      if (pdaManagementDiagnosticResponse) return pdaManagementDiagnosticResponse;

      const systemResetResponse = await handleSystemResetApi(request, env);
      if (systemResetResponse) return systemResetResponse;

      const userManagementResponse = await handleUserManagementApi(request, env);
      if (userManagementResponse) return userManagementResponse;

      const notificationResponse = await handleNotificationApi(request, env);
      if (notificationResponse) return notificationResponse;

      if (request.method === "GET" && url.pathname === "/api/agent/d173/reporter-online") {
        // D173: role-limited AGENT token; no arbitrary Web/Android session.
        const result=await authorizedAgentRead(request,env,"reporter-online");
        if(!result.ok||url.searchParams.get("include_lite")!=="1")return result;
        // Reuse the existing authorized roster request and cadence. No new
        // timer, listener, HA query or separate client request.
        const payload=await result.json() as Record<string,unknown>;
        try{return json({...payload,lite_status:"OK",lite_sessions:await readLiteSessionRoster(env)});}
        catch{return json({...payload,lite_status:"UNAVAILABLE",lite_sessions:[]});}
      }

      const readResponse = await handleReadApi(request, env);
      if (readResponse) return readResponse;

      // D167 temporal area reporting: authenticated existing management roles only.
      // Source is InventoryCore historical report batches, not live WMS/bin data.
      if (request.method === "GET" && url.pathname.startsWith("/api/admin/d167/report/")) {
        if (env.APP_ENV !== "beta") return json({ error: "D167_BETA_ONLY" }, 404);
        await requireUser(request, env, ["ROOT", "ADMIN", "PICKPACK_ADMIN"]);
        const path = url.pathname.slice("/api/admin/d167/report/".length);
        if (!["summary","detail","timeline"].includes(path)) return json({ error: "NOT_FOUND" }, 404);
        return coreStub(env).fetch("https://inventory-core.internal/d167/report/" + path + url.search);
      }

      const businessResponse = await handleBusinessApi(request, env, ctx);
      if (businessResponse) return businessResponse;

      // D170: the OAuth state cookie MUST be minted on the SAME hostname as
      // the Google-registered callback. The existing callback stays valid until
      // the Owner updates the registered URI and the protected Worker variable.
      // After D173-E019 legacy retirement only the official host is trusted; never forward
      // a token/state cookie across origins or accept a caller-supplied host.
      if (request.method === "GET" && url.pathname === "/api/oauth/google/start") {
        if (!oauthBindingsReady(env)) return json({ error: "oauth_not_configured" }, 503);
        let callbackHost = "";
        try {
          const configuredCallback = new URL(env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI!);
          if (configuredCallback.protocol === "https:" &&
              configuredCallback.pathname === "/api/oauth/google/callback") {
            callbackHost = configuredCallback.hostname;
          }
        } catch { /* invalid callback configuration: fail closed */ }
        const trustedHosts = ["inventory.supra.cc.cd"];
        if (!trustedHosts.includes(callbackHost) || !trustedHosts.includes(url.hostname)) {
          return json({ error: "oauth_callback_host_not_allowed" }, 503);
        }
        if (url.hostname !== callbackHost) {
          return new Response(null, {
            status: 302,
            headers: { location: `https://${callbackHost}/api/oauth/google/start`, "cache-control": "no-store" },
          });
        }
        return startGoogleOAuth(env);
      }
      if (request.method === "GET" && url.pathname === "/api/oauth/google/callback") {
        // D170: never exchange a Google code on a nonconfigured origin.
        // The OAuth state cookie must have been minted on this exact origin.
        let callbackMatches = false;
        try {
          const configuredCallback = new URL(env.GOOGLE_DRIVE_OAUTH_REDIRECT_URI || "");
          callbackMatches = configuredCallback.protocol === "https:" &&
            configuredCallback.origin === url.origin &&
            configuredCallback.pathname === "/api/oauth/google/callback" &&
            !configuredCallback.search && !configuredCallback.hash;
        } catch { /* missing/malformed OAuth config fails closed */ }
        if (!callbackMatches) return json({ error: "oauth_callback_origin_mismatch" }, 400);
        return googleOAuthCallback(request, env);
      }

      // D167 Web-only privileged meal amendment. Never relay the password/proof
      // into InventoryCore or include it in audit/realtime/provider payloads.
      if (url.pathname === "/api/reporter/meal-break/edit") {
        if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
        const actor = await requireUser(request, env, ["REPORTER", "ADMIN", "ROOT"]);
        let input: {
          period?:string; choice?:string; current_password?:string;
          expected_day_vn?:string; expected_confirmed_at?:string;
        };
        try {
          const body = await request.json();
          if (!body || typeof body !== "object" || Array.isArray(body))
            return json({ error: "INVALID_MEAL_EDIT" }, 400);
          input = body as typeof input;
        } catch { return json({ error: "INVALID_MEAL_EDIT" }, 400); }
        const proofText = String(input.current_password || "");
        if (proofText.length < 1 || proofText.length > 128)
          return json({ error: "CURRENT_PASSWORD_INVALID", message: "Cần nhập đúng mật khẩu xác nhận." }, 403);
        const proof = await verifyCurrentAuthenticationProof(env, actor, proofText);
        if (!proof.valid)
          return json({ error: "CURRENT_PASSWORD_INVALID", message: "Mật khẩu hoặc mã xác nhận không đúng." }, 403);
        const result = await coreStub(env).fetch("https://inventory-core.internal/d167/meal/edit", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            period: input.period, choice: input.choice,
            expected_day_vn: input.expected_day_vn,
            expected_confirmed_at: input.expected_confirmed_at,
            actor_id: actor.user_id, actor_name: actor.display_name || actor.employee_code || "",
            actor_role: actor.role, credential_mode: proof.mode,
          }),
        });
        const payload = await result.json() as Record<string, unknown>;
        if (result.ok && payload.status === "UPDATED") {
          await coreStub(env).fetch("https://inventory-core.internal/realtime/broadcast", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({
              event: "meal_break_confirmed", event_id: crypto.randomUUID(),
              scopes: ["meal_break", "reporter_queue", "reporter_overdue"],
              tags: ["role:REPORTER", "role:ADMIN", "role:ROOT"],
              metadata: { period: payload.period, day_vn: payload.day_vn,
                confirmed_at: payload.confirmed_at, source: "WEB_AUTHORIZED_MEAL_EDIT" },
            }),
          }).catch(() => undefined);
        }
        return json(payload, result.status);
      }

      // Historical schedule and meal choices are read only on the visible Web page.
      if (url.pathname === "/api/reporter/shift-history" && request.method === "GET") {
        if (env.APP_ENV !== "beta") return json({ error: "BETA_ONLY" }, 404);
        const identityToken = readBearerToken(request);
        const session = identityToken ? await verifyFirebaseIdToken(identityToken, env.FIREBASE_PROJECT_ID) : null;
        await requireUser(request, env, ["REPORTER", "ADMIN", "ROOT", "PICKPACK_ADMIN"]);
        if (session?.sessionChannel !== "WEB") return json({ error: "MANAGEMENT_WEB_ONLY" }, 403);
        const days = Math.min(60, Math.max(1, Math.trunc(Number(url.searchParams.get("days") || 7) || 7)));
        return coreStub(env).fetch("https://inventory-core.internal/d167/shift/history?days=" + days);
      }

      // D167: Reporter-owned meal confirmation, available to both Web and Android.
      // The durable object accepts the first valid confirmation only.
      if (url.pathname === "/api/reporter/meal-break") {
        if (request.method !== "GET" && request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
        const actor = await requireUser(request, env, ["REPORTER", "ADMIN", "ROOT"]);
        if (request.method === "GET") {
          return coreStub(env).fetch("https://inventory-core.internal/d167/meal/state");
        }
        const input = await request.json() as { period?: string; choice?: string };
        // Only the verified Web auth channel can bypass the Android reminder gate.
        const token = readBearerToken(request);
        const identity = token ? await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID) : null;
        const allowEarlyWeb = identity?.sessionChannel === "WEB";
        const result = await coreStub(env).fetch("https://inventory-core.internal/d167/meal/confirm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            period: input.period, choice: input.choice, actor_id: actor.user_id,
            actor_name: actor.display_name || actor.employee_code || "", allow_early_web: allowEarlyWeb,
          }),
        });
        const payload = await result.json() as Record<string, unknown>;
        if (result.ok && payload.status === "CONFIRMED" && payload.deadlines_adjusted) {
          await coreStub(env).fetch("https://inventory-core.internal/realtime/broadcast", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({
              event: "meal_break_confirmed", event_id: crypto.randomUUID(),
              scopes: ["meal_break", "reporter_queue", "reporter_overdue"],
              tags: ["role:REPORTER", "role:ADMIN", "role:ROOT"],
              metadata: { period: payload.period, day_vn: payload.day_vn, confirmed_at: payload.confirmed_at },
            }),
          }).catch(() => undefined);
        }
        return json(payload, result.status);
      }
      if (url.pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);
      if ((request.method === "GET" || request.method === "HEAD") && env.ASSETS) return env.ASSETS.fetch(request);
      return json({ error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof Response) return error;
      return json({ error: "internal_error" }, 500);
    }
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === "15 20 * * *") {
      ctx.waitUntil(runArchive(env).then(() => undefined).catch((error) =>
        console.error("archive_scheduled_failed", error instanceof Error ? error.message : "unknown")));
      ctx.waitUntil(reconcilePdaRegistrySheet(env).then(() => undefined).catch((error) =>
        console.error("pda_registry_reconcile_failed", error instanceof Error ? error.message : "unknown")));
    }
    if (controller.cron === "*/5 * * * *") {
      // D172: reuse the registered five-minute cron, no new trigger/resource.
      // Claim returns empty without calling Google when no OBPP outbox work.
      ctx.waitUntil((async()=>{
        await recoverObppSheetMirror(env);
        const tick = new Date(controller.scheduledTime);
        if (tick.getUTCHours() === 20 && tick.getUTCMinutes() === 0) {
          await repairObppSheetMirror(env);
          await drainObppSheets(env);
        }
      })().catch(() => console.error("obpp_sheet_reconcile_unavailable")));
      // Existing five-minute trigger: R2 archive reconciliation and retention
      // run on every tick; HR maintenance keeps its original cadence. No Drive
      // log retry or OAuth refresh is scheduled any more.
      ctx.waitUntil(runD173ScheduledMaintenance(env));
      // E146: only exact VN 14:00/22:00 slot and bounded retry ticks.
      // No new Cron trigger; no scan or Firestore write outside the slot.
      const pickerShiftTick = new Date(controller.scheduledTime);
      if ((pickerShiftTick.getUTCHours() === 7 || pickerShiftTick.getUTCHours() === 15) &&
          pickerShiftTick.getUTCMinutes() <= 30) {
        ctx.waitUntil(runD173PickerShiftCron(env, controller.scheduledTime).catch((error) =>
          console.error("picker_shift_cutoff_failed",
            error instanceof Error ? error.message : "unknown")));
      }
      ctx.waitUntil(reconcileRecentAgentKicks(env).then(() => undefined).catch((error) =>
        console.error("agent_kick_reconcile_failed", error instanceof Error ? error.message : "unknown")));
      ctx.waitUntil(maybeRunRelayAuditExport(env).then(() => undefined).catch((error) =>
        console.error("relay_audit_export_failed", error instanceof Error ? error.message : "unknown")));
      ctx.waitUntil(ensureHrDriveWatch(env).then(() => undefined).catch((error) =>
        console.error("hr_drive_watch_ensure_failed", error instanceof Error ? error.message : "unknown")));
      // E165: Service owns a 30-minute persistent checkpoint regardless of
      // Web visibility. Browser-only events must first reach InventoryCore;
      // a server checkpoint is not proof a closed browser produced UI logs.
      const tick = new Date(controller.scheduledTime);
      const vnTime = new Date(tick.getTime() + 7 * 60 * 60_000);
      // The checkpoint owns 06:00..22:00 VN even hours only. 30-minute cron
      // drains existing outbox only; it must not create 48 idle logs/day.
      // R3 quiet window: no NEW log-upload request may start between 00:00 and
      // 05:00 VN, so the old 00:00 slot is not replayed - the 06:00 turn is the
      // first normal turn after the window and carries the same day boundary.
      if ((vnTime.getUTCHours() >= 6 && vnTime.getUTCHours() <= 22 && vnTime.getUTCHours() % 2 === 0) && vnTime.getUTCMinutes() === 0) {
        const slot = String(vnTime.getUTCHours()).padStart(2, "0") +
          String(vnTime.getUTCMinutes()).padStart(2, "0");
        const vnDay = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
        }).format(tick).replace(/[^0-9]/g, "");
        const boundary = `server:scheduled:${vnDay}:${slot}`;
        ctx.waitUntil((async () => {
          const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("WEB_SERVER|" + boundary));
          const bundleId = Array.from(new Uint8Array(raw), b => b.toString(16).padStart(2, "0")).join("");
          const payload = {
            format: "d171-server-checkpoint-v1",
            slot_vn: slot, day_vn: vnDay,
            source: "SERVER_ONLY_NO_BROWSER_SESSION",
            server_archive_drainer: "FIVE_MINUTE_EXISTING_CRON",
            browser_local_logs: "SEPARATE_NEXT_ONLINE_SESSION",
            provider_usage: "NOT_BILLED_USAGE_DO_NOT_INFER",
          };
          const payloadRaw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(payload)));
          const contentSha256 = Array.from(new Uint8Array(payloadRaw), b => b.toString(16).padStart(2, "0")).join("");
          await uploadRuntimeLog(env, {
            user_id: "web-server", employee_code: null,
            display_name: "Inventory Worker Scheduler", role: "SYSTEM",
          }, {
            source: "WEB", severity: "INFO", reason: `scheduled_${vnDay}-${slot}`,
            generated_at: tick.toISOString(), bundle_id: bundleId,
            content_sha256: contentSha256, receipt_capabilities: ["archive_receipt_v2"],
            boundary_id: boundary, trace_id: boundary,
            device: {device_id: "inventory-worker", platform: "cloudflare-cron"},
            payload,
          });
        })().catch(error => console.error("d171_server_log_checkpoint_failed",
          error instanceof Error ? error.name : "ERROR")));
      }
      if (shouldRetryDailyLauncherPassword(new Date())) {
        ctx.waitUntil(ensureDailyLauncherPassword(env).then(() => undefined).catch((error) =>
          console.error("launcher_password_daily_delivery_failed", error instanceof Error ? error.message : "unknown")));
      }
      // D136: provider Usage polling/snapshot publication retired. No periodic
      // Monitoring API calls and no usage_current Firestore writes are scheduled.
    }
  },
} satisfies ExportedHandler<Env>;
