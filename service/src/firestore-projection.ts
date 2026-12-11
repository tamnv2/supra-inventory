import { getServiceAccountAccessToken } from "./hr-source";
import { onlinePickerProjectionData } from "./notifications-core";

interface ProjectionWriteEnv {
  FIREBASE_PROJECT_ID: string;
  GOOGLE_RUNTIME_SA_JSON?: string;
}

interface ProjectionEnv extends ProjectionWriteEnv {
  INVENTORY_CORE: DurableObjectNamespace;
}

type FirestoreValue =
  | { stringValue: string }
  | { integerValue: string }
  | { timestampValue: string }
  | { booleanValue: boolean }
  | { nullValue: null }
  | { arrayValue: { values?: FirestoreValue[] } }
  | { mapValue: { fields: Record<string, FirestoreValue> } };

const DATASTORE_SCOPE = "https://www.googleapis.com/auth/datastore";
let cachedDatastoreToken: { value: string; expires_at_ms: number } | null = null;

function field(value: unknown): FirestoreValue {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number" && Number.isFinite(value)) return { integerValue: String(Math.trunc(value)) };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(field) } };
  if (typeof value === "object") {
    const fields: Record<string, FirestoreValue> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) fields[key] = field(child);
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function document(fields: Record<string, unknown>): { fields: Record<string, FirestoreValue> } {
  return { fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, field(value)])) };
}

async function accessToken(env: ProjectionWriteEnv): Promise<string> {
  if (!env.GOOGLE_RUNTIME_SA_JSON) throw new Error("GOOGLE_RUNTIME_NOT_CONFIGURED");
  const now = Date.now();
  if (cachedDatastoreToken && cachedDatastoreToken.expires_at_ms > now + 60_000) return cachedDatastoreToken.value;
  const value = (await getServiceAccountAccessToken(env.GOOGLE_RUNTIME_SA_JSON, DATASTORE_SCOPE)).accessToken;
  cachedDatastoreToken = { value, expires_at_ms: now + 50 * 60_000 };
  return value;
}

function documentUrl(env: ProjectionWriteEnv, collection: string, id: string): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;
}


type OperatingScheduleProjection = {
  schedule_key: string;
  version: number;
  decision: string;
  decision_boundary_ms: number;
  open_until_ms: number;
  updated_at_ms: number;
  updated_by_agent_instance_id: string;
};

function firestoreString(fields: Record<string, { stringValue?: string; integerValue?: string }> | undefined, key: string): string {
  return String(fields?.[key]?.stringValue || "");
}

function firestoreInt(fields: Record<string, { stringValue?: string; integerValue?: string }> | undefined, key: string): number {
  const value = Number(fields?.[key]?.integerValue || 0);
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export async function readOperatingScheduleProjectionExact(
  env: ProjectionWriteEnv,
): Promise<OperatingScheduleProjection | null> {
  const token = await accessToken(env);
  const response = await fetch(documentUrl(env, "relay_poc_coordination", "operating_schedule"), {
    method: "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`OPERATING_SCHEDULE_EXACT_READ_HTTP_${response.status}`);
  const payload = (await response.json()) as {
    fields?: Record<string, { stringValue?: string; integerValue?: string }>;
  };
  const fields = payload.fields;
  const scheduleKey = firestoreString(fields, "schedule_key");
  const version = firestoreInt(fields, "version");
  const decision = firestoreString(fields, "decision").toUpperCase();
  const decisionBoundaryMs = firestoreInt(fields, "decision_boundary_ms");
  const openUntilMs = firestoreInt(fields, "open_until_ms");
  if (
    !/^\d{8}$/.test(scheduleKey) ||
    version <= 0 ||
    !["CONTINUE","STOP","MANUAL_ADJUST","EARLY_START","CANCEL_OVERTIME"].includes(decision) ||
    openUntilMs <= 0 ||
    openUntilMs < decisionBoundaryMs
  ) return null;
  return {
    schedule_key: scheduleKey,
    version,
    decision,
    decision_boundary_ms: decisionBoundaryMs,
    open_until_ms: openUntilMs,
    updated_at_ms: firestoreInt(fields, "updated_at_ms") || version,
    updated_by_agent_instance_id: firestoreString(fields, "updated_by_agent_instance_id"),
  };
}

export async function publishAgentSupportLogRequest(
  env: ProjectionWriteEnv,
  input: {
    request_id: string;
    trace_id: string;
    issued_at_ms: number;
    expires_at_ms: number;
    issued_by_user_id: string;
    issued_by_login: string;
  },
): Promise<void> {
  const token = await accessToken(env);
  const fields = document({
    support_request_id: input.request_id,
    support_trace_id: input.trace_id,
    support_issued_at_ms: Math.trunc(input.issued_at_ms),
    support_expires_at_ms: Math.trunc(input.expires_at_ms),
    support_issued_by_user_id: input.issued_by_user_id,
    support_issued_by_login: input.issued_by_login,
  }).fields;
  const mask = [
    "support_request_id",
    "support_trace_id",
    "support_issued_at_ms",
    "support_expires_at_ms",
    "support_issued_by_user_id",
    "support_issued_by_login",
  ].map((name) => `updateMask.fieldPaths=${encodeURIComponent(name)}`).join("&");
  const response = await fetch(
    documentUrl(env, "relay_poc_coordination", "primary_handoff") + "?" + mask,
    {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ fields }),
    },
  );
  if (!response.ok) throw new Error(`AGENT_SUPPORT_CONTROL_WRITE_HTTP_${response.status}`);
}

/**
 * D173-E146: A stale 14:00/22:00 delivery retry must NEVER lower an Agent's
 * newer revoked_generation. Firestore's atomic maximum transform keeps this
 * write monotonic without another GET/polling request or any new collection.
 * Existing Agent revoke writer and Android listener are otherwise untouched.
 */
export async function publishPickerShiftCutoffRevocation(
  env: ProjectionWriteEnv,
  input: { user_id: string; firebase_uid: string; revoked_generation: number; kicked_at_ms: number },
): Promise<void> {
  const userId = String(input.user_id || "").trim();
  const firebaseUid = String(input.firebase_uid || "").trim();
  const generation = Math.trunc(Number(input.revoked_generation));
  const kickedAt = Math.trunc(Number(input.kicked_at_ms));
  if (!userId || !firebaseUid || !Number.isSafeInteger(generation) || generation < 1 ||
      !Number.isSafeInteger(kickedAt) || kickedAt <= 0) {
    throw new Error("PICKER_SHIFT_REVOKE_INVALID_IDENTITY");
  }
  const token = await accessToken(env);
  const documentName = documentUrl(env, "picker_session_controls", firebaseUid)
    .replace("https://firestore.googleapis.com/v1/", "");
  const project = encodeURIComponent(env.FIREBASE_PROJECT_ID);
  const commitUrl = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:commit`;
  const write = {
    update: {
      name: documentName,
      fields: document({ firebase_uid: firebaseUid, user_id: userId }).fields,
    },
    updateMask: { fieldPaths: ["firebase_uid", "user_id"] },
    updateTransforms: [
      { fieldPath: "revoked_generation", maximum: { integerValue: String(generation) } },
      { fieldPath: "kicked_at_ms", maximum: { integerValue: String(kickedAt) } },
    ],
  };
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(commitUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ writes: [write] }),
    });
    if (response.ok) return;
    lastStatus = response.status;
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) break;
  }
  throw new Error("PICKER_SHIFT_REVOKE_MONOTONIC_COMMIT_HTTP_" + lastStatus);
}

// E185: bounded CAS append to the already-listened Agent sync document.
// Each command remains a hint; the target must separately claim DO authority.
export async function publishAgentRemoteCommand(
  env: ProjectionWriteEnv,
  command: {
    command_id: string; target_agent_id: string; action: string;
    issued_at_ms: number; expires_at_ms: number;
  },
): Promise<void> {
  const token = await accessToken(env);
  const url = documentUrl(env, "relay_poc_coordination", "agent_sync");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await fetch(url, {
      method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (!current.ok) throw new Error(`AGENT_REMOTE_SYNC_READ_HTTP_${current.status}`);
    const document = await current.json() as {
      updateTime?: string; fields?: {
        remote_agent_commands_json?: { stringValue?: string };
      };
    };
    let previous: Array<typeof command> = [];
    try {
      const raw = document.fields?.remote_agent_commands_json?.stringValue || "[]";
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) previous = parsed as Array<typeof command>;
    } catch { previous = []; }
    const entries = previous.filter(item =>
      item && item.command_id !== command.command_id &&
      Number(item.expires_at_ms || 0) > Date.now() &&
      typeof item.target_agent_id === "string");
    entries.push(command);
    const recent = entries.slice(-20);
    const mask = "updateMask.fieldPaths=remote_agent_commands_json";
    const precondition = document.updateTime
      ? "&currentDocument.updateTime=" + encodeURIComponent(document.updateTime) : "";
    const result = await fetch(url + "?" + mask + precondition, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, accept: "application/json",
        "content-type": "application/json" },
      body: JSON.stringify({ fields: {
        remote_agent_commands_json: { stringValue: JSON.stringify(recent) },
      } }),
    });
    if (result.ok) return;
    if (![409, 412].includes(result.status)) throw new Error(`AGENT_REMOTE_SYNC_HTTP_${result.status}`);
  }
  throw new Error("AGENT_REMOTE_SYNC_CAS_RETRIES_EXHAUSTED");
}

export async function publishPickerSessionRevocation(
  env: ProjectionWriteEnv,
  input: {
    user_id: string;
    firebase_uid: string;
    revoked_generation: number;
    kicked_at_ms: number;
    issued_by_user_id: string;
    issued_by_agent_instance_id: string;
  },
): Promise<void> {
  const token = await accessToken(env);
  const fields = document({
    firebase_uid: input.firebase_uid,
    user_id: input.user_id,
    revoked_generation: Math.max(1, Math.trunc(input.revoked_generation)),
    kicked_at_ms: Math.max(0, Math.trunc(input.kicked_at_ms)),
    kicked_by_user_id: input.issued_by_user_id,
    kicked_by_agent_id: input.issued_by_agent_instance_id,
    source: "D161_SINGLE_REVOKE_SERVER_AUTHORITY",
  }).fields;
  const mask = [
    "firebase_uid",
    "user_id",
    "revoked_generation",
    "kicked_at_ms",
    "kicked_by_user_id",
    "kicked_by_agent_id",
    "source",
  ].map((name) => `updateMask.fieldPaths=${encodeURIComponent(name)}`).join("&");
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(
      documentUrl(env, "picker_session_controls", input.firebase_uid) + "?" + mask,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({ fields }),
      },
    );
    if (response.ok) return;
    lastStatus = response.status;
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) break;
  }
  throw new Error(`PICKER_SESSION_REVOKE_SIGNAL_HTTP_${lastStatus}`);
}

async function putDocument(
  env: ProjectionWriteEnv,
  collection: string,
  id: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const token = await accessToken(env);
  const response = await fetch(documentUrl(env, collection, id), {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(document(fields)),
  });
  if (!response.ok) throw new Error(`FIRESTORE_PROJECTION_WRITE_HTTP_${response.status}`);
}

// Existing registered coordination collection; strictly data-free invalidation.
export async function publishLiteRosterSignal(env:ProjectionWriteEnv):Promise<void>{
  await putDocument(env,"relay_poc_coordination","lite_roster_signal",{schema_version:1,revision:crypto.randomUUID(),changed_at_ms:Date.now()});
}
async function deleteDocument(env: ProjectionWriteEnv, collection: string, id: string): Promise<void> {
  const token = await accessToken(env);
  const response = await fetch(documentUrl(env, collection, id), {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok && response.status !== 404) throw new Error(`FIRESTORE_PROJECTION_DELETE_HTTP_${response.status}`);
}

export async function clearPickerNotificationTargets(
  env: ProjectionWriteEnv,
  userIds: string[],
): Promise<number> {
  const unique = [...new Set(
    (userIds || [])
      .map((value) => String(value || "").trim())
      .filter((value) => /^[A-Za-z0-9._:-]{1,180}$/.test(value)),
  )].slice(0, 2000);
  if (!unique.length) return 0;

  const token = await accessToken(env);
  let deleted = 0;
  for (let offset = 0; offset < unique.length; offset += 450) {
    const chunk = unique.slice(offset, offset + 450);
    const response = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents:commit`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          writes: chunk.map((userId) => ({
            delete: `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/picker_notification_targets/${userId}`,
          })),
        }),
      },
    );
    if (!response.ok) throw new Error(`FIRESTORE_NOTIFICATION_TARGET_BULK_DELETE_HTTP_${response.status}`);
    deleted += chunk.length;
  }
  return deleted;
}

// Do not delete a replacement PDA's newly mirrored token.
export async function deleteLiteNotificationTargetIfUnchanged(
  env: ProjectionWriteEnv,userId:string,updateTime:string,
):Promise<void>{
  if(!updateTime||!Number.isFinite(Date.parse(updateTime)))return;
  const token=await accessToken(env);
  const response=await fetch(documentUrl(env,"picker_notification_targets",userId)+"?"+new URLSearchParams({"currentDocument.updateTime":updateTime}),{
    method:"DELETE",headers:{authorization:"Bearer "+token,accept:"application/json"},
  });
  if(!response.ok&&![404,409,412].includes(response.status))throw new Error("LITE_NOTIFICATION_CLEANUP_HTTP_"+response.status);
}

export async function mirrorPickerNotificationTarget(
  env: ProjectionEnv,
  input: {
    user_id: string;
    device_id: string;
    platform: string;
    token?: string;
    enabled: boolean;
  },
): Promise<void> {
  const userId = input.user_id.trim();
  if (!userId) return;
  if (!input.enabled) {
    await deleteDocument(env, "picker_notification_targets", userId);
    return;
  }
  if (input.platform !== "ANDROID" || !input.token) return;
  await putDocument(env, "picker_notification_targets", userId, {
    user_id: userId,
    device_id: input.device_id,
    token: input.token,
    platform: "ANDROID",
    enabled: true,
    updated_at: new Date().toISOString(),
  });
}

type PickerProjectionPayload = {
  items?: Array<{
    user_id?: unknown;
    firebase_uid?: unknown;
    session_generation?: unknown;
    source?: unknown;
    employee_code?: unknown;
    display_name?: unknown;
    contractor_name?: unknown;
    device_id?: unknown;
    app_version?: unknown;
    login_at?: unknown;
    device_seen_at?: unknown;
    status?: unknown;
  }>;
  generated_at?: unknown;
  semantic_signature?: unknown;
  projection_current?: unknown;
};
type PresenceRemoval = { user_id: string; session_generation: number };
function normalizePresenceRemovals(rows: PresenceRemoval[]): PresenceRemoval[] {
  const latest = new Map<string, number>();
  for (const row of rows || []) {
    const userId = String(row?.user_id || "").trim(), generation = Math.max(0, Math.trunc(Number(row?.session_generation || 0)));
    if (!userId || generation <= 0) continue;
    latest.set(userId, Math.max(generation, latest.get(userId) || 0));
  }
  return [...latest.entries()].map(([user_id, session_generation]) => ({ user_id, session_generation }));
}

async function writePickerPresenceProjection(
  env: ProjectionWriteEnv,
  payload: PickerProjectionPayload,
  reason = "SNAPSHOT_REFRESH",
  writeProjection = true,
  removals: PresenceRemoval[] = [],
): Promise<void> {
  const pickers = (payload.items || []).slice(0, 2000).map((item) => ({
    user_id: String(item.user_id || ""),
    firebase_uid: String(item.firebase_uid || ""),
    session_generation: Number(item.session_generation || 0),
    source: String(item.source || "LOGIN") === "PICKLIST" ? "PICKLIST" : "LOGIN",
    employee_code: String(item.employee_code || ""),
    display_name: String(item.display_name || ""),
    contractor_name: String(item.contractor_name || ""),
    device_id: String(item.device_id || ""),
    app_version: String(item.app_version || "").slice(0,100),
    login_at: item.login_at || null,
    device_seen_at: item.device_seen_at || null,
    status: "PDA_READY",
  }));
  const now = new Date();
  if (writeProjection) {
    await putDocument(env, "picker_presence_projection", "current", {
      schema_version: 4,
      presence_source: "ANDROID_SESSION_AUTHORITY",
      updated_at: now.toISOString(),
      source_generated_at: payload.generated_at || null,
      count: pickers.length,
      pickers,
    });
  }

  // Best-effort hint only; never change the outcome of an already committed
  // authoritative Picker projection. The bounded client fallback reconciles loss.
  if(writeProjection)await publishLiteRosterSignal(env).catch(()=>undefined);
  // D132: one fixed single-slot control event restores event-driven delivery to
  // the current PRIMARY without adding a new poll loop or per-PDA heartbeat.
  // Repeated changes overwrite this same document; Agent ACK is race-safe by updateTime.
  await putDocument(env, "relay_poc_jobs", "picker_presence_current", {
    request_id: "picker_presence_current",
    status: "PENDING",
    source: "ANDROID_PRESENCE_V1",
    created_at: now,
    schema_version: 4,
    reason,
    removed_sessions_json: JSON.stringify(normalizePresenceRemovals(removals)),
    count: pickers.length,
    pickers,
  });
}

export async function syncPickerPresenceProjection(env: ProjectionEnv, reason = "SNAPSHOT_REFRESH", removals: PresenceRemoval[] = []): Promise<void> {
  const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName("inventory-core"));
  const response = await core.fetch("https://inventory-core.internal/notifications/online-pickers");
  if (!response.ok) throw new Error("ONLINE_PICKERS_HTTP_" + response.status);
  const payload = (await response.json()) as PickerProjectionPayload;
  const semanticSignature = String(payload.semantic_signature || "");
  const projectionCurrent = payload.projection_current === true && /^[0-9a-f]{64}$/.test(semanticSignature);
  const normalizedRemovals = normalizePresenceRemovals(removals);
  if (projectionCurrent && normalizedRemovals.length === 0) return;
  await writePickerPresenceProjection(env, payload, reason, !projectionCurrent, normalizedRemovals);
  if (!projectionCurrent) {
    const ack = await core.fetch("https://inventory-core.internal/notifications/online-pickers/projection-ack", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: semanticSignature }) });
    if (!ack.ok) throw new Error("ONLINE_PICKERS_PROJECTION_ACK_HTTP_" + ack.status);
  }
}

export async function syncPickerPresenceProjectionFromState(
  state: DurableObjectState,
  env: ProjectionWriteEnv,
  excludeConnectionId = "",
  reason = "SOCKET_CHANGE",
): Promise<void> {
  await writePickerPresenceProjection(
    env,
    onlinePickerProjectionData(state, excludeConnectionId) as PickerProjectionPayload,
    reason,
  );
}

type AgentKickSnapshot = {
  user_id?: unknown;
  firebase_uid?: unknown;
  revoked_generation?: unknown;
  kicked_at_ms?: unknown;
};

function restStringField(fields: Record<string, { stringValue?: string }> | undefined, key: string): string {
  return String(fields?.[key]?.stringValue || "");
}

export async function reconcileRecentAgentKicks(env: ProjectionEnv): Promise<void> {
  if (!env.GOOGLE_RUNTIME_SA_JSON) return;
  const token = await accessToken(env);
  const response = await fetch(documentUrl(env, "relay_poc_coordination", "agent_sync"), {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`AGENT_KICK_RECONCILE_READ_HTTP_${response.status}`);

  const payload = await response.json() as {
    fields?: Record<string, { stringValue?: string }>;
  };
  const raw = restStringField(payload.fields, "kicks_json");
  if (!raw) return;

  let rows: AgentKickSnapshot[] = [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) rows = parsed.slice(0, 500);
  } catch {
    throw new Error("AGENT_KICK_RECONCILE_INVALID_JSON");
  }

  const now = Date.now();
  const recent = rows.filter((row) => {
    const kickedAtMs = Number(row.kicked_at_ms || 0);
    return kickedAtMs > 0 && kickedAtMs <= now + 60_000 && now - kickedAtMs <= 15 * 60_000;
  });
  if (!recent.length) return;

  const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName("inventory-core"));
  const removals: PresenceRemoval[] = [];
  for (const row of recent) {
    const userId = String(row.user_id || "").trim();
    const firebaseUid = String(row.firebase_uid || "").trim();
    const revokedGeneration = Math.max(0, Math.trunc(Number(row.revoked_generation || 0)));
    if (!userId || !firebaseUid || revokedGeneration <= 0) continue;
    const revoke = await core.fetch("https://inventory-core.internal/auth/revoke-android-session", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user_id: userId,
        firebase_uid: firebaseUid,
        revoked_generation: revokedGeneration,
        force_current: false,
      }),
    });
    if (!revoke.ok && revoke.status !== 404) {
      throw new Error(`AGENT_KICK_RECONCILE_CORE_HTTP_${revoke.status}`);
    }
    const result = await revoke.json() as { status?: string };
    if (result.status === "android_session_revoked") {
      removals.push({ user_id: userId, session_generation: revokedGeneration });
      await deleteDocument(env, "picker_notification_targets", userId).catch(() => undefined);
    }
  }
  if (removals.length) await syncPickerPresenceProjection(env, "AGENT_KICK_SCHEDULED_RECONCILE", removals);
}

export async function refreshPickerProjectionBestEffort(env: ProjectionEnv, reason = "SNAPSHOT_REFRESH", removals: PresenceRemoval[] = []): Promise<void> {
  try {
    await syncPickerPresenceProjection(env, reason, removals);
  } catch {
    // D119 projection failure must never roll back existing login/device business behavior.
  }
}


// E541: same per-account Firestore document and precondition contract as
// FirestoreAgentSessionGate.cs v195. The Worker alone chooses the Lite instance.
// No alternate session collection or periodic task is introduced.
export interface AgentLiteClaim {
  uid: string;
  userId: string;
  instance: string;
  machine: string;
  updateTime: string;
}
// Presentation metadata only: the existing machine field is a display
// string, never identity or authority. Retains compatibility with v195's
// five-field session CAS and avoids an additional document or index.
export function liteMachineLabel(machine:string,version:string):string {
  const raw=machine.replace(/^\[Lite [0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\] /,"");
  return /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)
    ? ("[Lite "+version+"] "+raw).slice(0,160):machine;
}

// Read current shared claims only, never HA candidates. A retained Agent
// session does not prove a connected process, so no online/heartbeat claim.
export async function readLiteSessionRoster(env:ProjectionWriteEnv) {
  const token=await accessToken(env);
  const endpoint="https://firestore.googleapis.com/v1/projects/"+encodeURIComponent(env.FIREBASE_PROJECT_ID)+"/databases/(default)/documents:runQuery";
  const path="agent_instance_id";
  const result=await fetch(endpoint,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json",accept:"application/json"},
    body:JSON.stringify({structuredQuery:{
      from:[{collectionId:"relay_poc_agent_sessions"}],
      select:{fields:["agent_instance_id","agent_admin_user_id","machine","claimed_at_ms"].map(fieldPath=>({fieldPath}))},
      where:{compositeFilter:{op:"AND",filters:[
        {fieldFilter:{field:{fieldPath:path},op:"GREATER_THAN_OR_EQUAL",value:{stringValue:"lite-"}}},
        {fieldFilter:{field:{fieldPath:path},op:"LESS_THAN",value:{stringValue:"lite."}}}
      ]}},limit:101
    }})});
  if(!result.ok)throw new Error("LITE_ROSTER_QUERY_HTTP_"+result.status);
  const response=await result.json() as Array<{document?:{fields?:Record<string,FirestoreValue>}}>;
  if(!Array.isArray(response))throw new Error("LITE_ROSTER_QUERY_INVALID");
  const docs=response.filter(row=>row.document);
  if(docs.length>100)throw new Error("LITE_ROSTER_LIMIT");
  return docs.flatMap(row=>{
    const fields=row.document?.fields;
    const get=(key:string)=>{const v=fields?.[key];return v&&"stringValue" in v?v.stringValue:"";};
    const instance=get("agent_instance_id"),user=get("agent_admin_user_id"),label=get("machine");
    const stamp=fields?.claimed_at_ms;const at=stamp&&"integerValue" in stamp?Number(stamp.integerValue):NaN;
    if(!/^lite-[0-9a-f]{32}$/.test(instance)||!user||user.length>180||label.length>160||
       !Number.isSafeInteger(at)||at<=0||at>Date.now()+30000)return [];
    const version=label.match(/^\[Lite (\d{1,5}\.\d{1,5}\.\d{1,5})\] /);
    return [{user_id:user,instance_id:instance,machine:version?label.slice(version[0].length):label,
      app_version:version?version[1]:"",login_at:new Date(at).toISOString(),connection_status:"UNKNOWN"}];
  });
}

export function agentLiteSessionStore(env: ProjectionWriteEnv) {
  function url(uid: string): string {
    if (!uid || uid.length > 128 || /[\/\x00-\x1f\x7f]/.test(uid)) throw new Error("LITE_UID_INVALID");
    return documentUrl(env, "relay_poc_agent_sessions", uid);
  }
  async function headers(): Promise<Record<string, string>> {
    return { authorization: "Bearer " + await accessToken(env), accept: "application/json", "content-type": "application/json" };
  }
  const race = (status: number) => status === 409 || status === 412;
  return {
    async read(uid: string): Promise<AgentLiteClaim | null> {
      const response = await fetch(url(uid), { headers: await headers() });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("LITE_SESSION_READ_HTTP_" + response.status);
      const doc = await response.json() as { updateTime?: string; fields?: Record<string, { stringValue?: string }> };
      const read = (key: string) => firestoreString(doc.fields, key);
      const instance = read("agent_instance_id");
      const userId = read("agent_admin_user_id");
      const machine = read("machine");
      if (read("firebase_uid") !== uid || !userId || userId.length > 180 ||
          instance.length < 8 || instance.length > 160 || /[\x00-\x1f\x7f]/.test(instance) ||
          !doc.updateTime || !Number.isFinite(Date.parse(doc.updateTime))) throw new Error("LITE_SESSION_MALFORMED");
      return { uid, userId, instance, machine, updateTime: doc.updateTime };
    },
    async claim(uid: string, userId: string, instance: string, machine: string, previous: AgentLiteClaim | null): Promise<boolean> {
      if (!/^lite-[0-9a-f]{32}$/.test(instance) || !userId || userId.length > 180 ||
          !machine || machine.length > 160 || /[\x00-\x1f\x7f]/.test(machine) ||
          (previous && (previous.uid !== uid || previous.userId !== userId || !previous.updateTime))) {
        throw new Error("LITE_SESSION_CLAIM_INVALID");
      }
      const fields = { firebase_uid: uid, agent_instance_id: instance, agent_admin_user_id: userId,
        machine, claimed_at_ms: Date.now() };
      const query = new URLSearchParams();
      for (const name of Object.keys(fields)) query.append("updateMask.fieldPaths", name);
      if (previous) query.set("currentDocument.updateTime", previous.updateTime);
      else query.set("currentDocument.exists", "false");
      const response = await fetch(url(uid) + "?" + query.toString(), {
        method: "PATCH", headers: await headers(), body: JSON.stringify(document(fields)),
      });
      if (race(response.status)) return false;
      if (!response.ok) throw new Error("LITE_SESSION_CLAIM_HTTP_" + response.status);
      return true;
    },
    async updateMachineLabel(current:AgentLiteClaim,machine:string):Promise<boolean>{
      if(machine===current.machine)return true;
      if(!/^lite-[0-9a-f]{32}$/.test(current.instance)||!machine||machine.length>160||!current.updateTime)return false;
      const query=new URLSearchParams({"updateMask.fieldPaths":"machine","currentDocument.updateTime":current.updateTime});
      const response=await fetch(url(current.uid)+"?"+query,{method:"PATCH",headers:await headers(),body:JSON.stringify(document({machine}))});
      if(race(response.status)||response.status===404)return false;
      if(!response.ok)throw new Error("LITE_SESSION_METADATA_HTTP_"+response.status);
      return true;
    },
    async release(current: AgentLiteClaim): Promise<boolean> {
      if (!/^lite-[0-9a-f]{32}$/.test(current.instance) || !current.updateTime) throw new Error("LITE_SESSION_RELEASE_INVALID");
      const query = new URLSearchParams({ "currentDocument.updateTime": current.updateTime });
      const response = await fetch(url(current.uid) + "?" + query.toString(), {
        method: "DELETE", headers: await headers(),
      });
      if (race(response.status) || response.status === 404) return false;
      if (!response.ok) throw new Error("LITE_SESSION_RELEASE_HTTP_" + response.status);
      return true;
    },
  };
}


// E541: only the Worker can create Lite relay jobs. The existing Firestore
// session, roles, lease and job are read in one transaction, never in a
// background loop. A v195 lease without the explicit current heartbeat
// capability marker cannot admit Lite work.
export interface AgentLiteRelayActor {
  uid:string; userId:string; instance:string; employeeCode:string; displayName:string; role:"ADMIN"|"PICKPACK_ADMIN";
}
type LiteRelayDoc = {name:string;updateTime?:string;fields?:Record<string,FirestoreValue>};
type LiteRelayResult = {status:string;request_id?:string;suffix?:string;lookup_status?:string;
  resolved_picklist_code?:string;agent_instance_id?:string;agent_login_name?:string;
  terminal_at_ms?:number;reason?:string};
export function agentLiteRelayStore(env:ProjectionWriteEnv) {
  const root="projects/"+env.FIREBASE_PROJECT_ID+"/databases/(default)/documents";
  const endpoint="https://firestore.googleapis.com/v1/"+root;
  const name=(collection:string,id:string)=>root+"/"+collection+"/"+id;
  const s=(doc:LiteRelayDoc|null|undefined,k:string)=> {
    const v=doc?.fields?.[k];return v&&"stringValue" in v?v.stringValue:"";
  };
  const n=(doc:LiteRelayDoc|null|undefined,k:string)=> {
    const v=doc?.fields?.[k];return v&&"integerValue" in v?Number(v.integerValue):NaN;
  };
  const b=(doc:LiteRelayDoc|null|undefined,k:string)=> {
    const v=doc?.fields?.[k];return !!(v&&"booleanValue" in v&&v.booleanValue);
  };
  const safeId=(v:string)=>v.length>0&&v.length<=180&&!/[\/\x00-\x1f\x7f]/.test(v)&&v!=="."&&v!=="..";
  const valid=(actor:AgentLiteRelayActor)=>safeId(actor.uid)&&!!actor.userId&&/^lite-[0-9a-f]{32}$/.test(actor.instance)&&["ADMIN","PICKPACK_ADMIN"].includes(actor.role);
  const current=(doc:LiteRelayDoc|null|undefined,a:AgentLiteRelayActor)=>
    s(doc,"firebase_uid")===a.uid&&s(doc,"agent_admin_user_id")===a.userId&&s(doc,"agent_instance_id")===a.instance;
  const owns=(doc:LiteRelayDoc|null|undefined,a:AgentLiteRelayActor,id:string)=>
    s(doc,"source")==="AGENT_LITE_CONFIRM_V1"&&s(doc,"request_id")===id&&s(doc,"sender_uid")===a.uid&&
    s(doc,"sender_user_id")===a.userId&&s(doc,"sender_agent_instance_id")===a.instance;
  const project=(doc:LiteRelayDoc,id:string):LiteRelayResult=>{
    const status=s(doc,"status");
    if(status==="PENDING")return {status:"PENDING",request_id:id,suffix:s(doc,"suffix")};
    if(status!=="ACK")return {status:"UNKNOWN",request_id:id};
    return {status:"ACK",request_id:id,suffix:s(doc,"suffix"),lookup_status:s(doc,"lookup_status"),
      resolved_picklist_code:s(doc,"resolved_picklist_code"),agent_instance_id:s(doc,"agent_instance_id"),
      agent_login_name:s(doc,"agent_login_name"),terminal_at_ms:n(doc,"terminal_at_ms")};
  };
  async function withTransaction<T>(fn:(transaction:string,headers:Record<string,string>,markCommitted:()=>void)=>Promise<T>):Promise<T>{
    const headers={authorization:"Bearer "+await accessToken(env),"content-type":"application/json",accept:"application/json"};
    const begun=await fetch(endpoint+":beginTransaction",{method:"POST",headers,body:JSON.stringify({options:{readWrite:{}}})});
    if(!begun.ok)throw new Error("LITE_TRANSACTION_BEGIN");
    const transaction=(await begun.json() as {transaction?:string}).transaction;
    if(!transaction)throw new Error("LITE_TRANSACTION_MISSING");
    let committed=false;
    try{return await fn(transaction,headers,()=>{committed=true;});}
    finally{
      // A commit may already have finished; rollback is best effort, not retry.
      if(!committed) await fetch(endpoint+":rollback",{method:"POST",headers,body:JSON.stringify({transaction})}).catch(()=>undefined);
    }
  }
  async function read(transaction:string,headers:Record<string,string>,names:string[]){
    const response=await fetch(endpoint+":batchGet",{method:"POST",headers,body:JSON.stringify({documents:names,transaction})});
    if(!response.ok)throw new Error("LITE_TRANSACTION_READ");
    const rows=await response.json() as Array<{found?:LiteRelayDoc;missing?:string}>;
    if(!Array.isArray(rows))throw new Error("LITE_TRANSACTION_RESPONSE");
    const map=new Map<string,LiteRelayDoc|null>();
    for(const row of rows){
      const id=row.found?.name||row.missing;
      if(!id||!names.includes(id)||map.has(id)||(!row.found&&!row.missing))throw new Error("LITE_TRANSACTION_RESPONSE");
      map.set(id,row.found||null);
    }
    if(map.size!==names.length)throw new Error("LITE_TRANSACTION_INCOMPLETE");
    return names.map(id=>map.get(id)||null);
  }
  async function ready(roles:LiteRelayDoc|null,tx:string,headers:Record<string,string>){
    const generation=s(roles,"generation"),primary=s(roles,"primary_agent_instance_id");
    if(!/^[0-9a-f]{32}$/.test(generation)||!safeId(primary)||primary.startsWith("lite-"))return false;
    const [lease]=await read(tx,headers,[name("relay_poc_coordination","lease_"+generation)]);
    const updated=Date.parse(lease?.updateTime||"");
    const age=Date.now()-updated;
    const heartbeat=n(lease,"heartbeat_at_ms");
    // A recent unrelated PATCH must not revive an old capability heartbeat.
    // Allow bounded client clock skew relative to the authoritative write time.
    if(!(age>=0&&age<15000)||!Number.isSafeInteger(heartbeat)||heartbeat<=0||Math.abs(updated-heartbeat)>=15000||
      s(lease,"generation")!==generation||s(lease,"primary_agent_instance_id")!==primary||
      !b(lease,"wms_ready")||!b(lease,"agent_lite_ready")||n(lease,"agent_lite_ready_at_ms")!==heartbeat||
      n(lease,"agent_lite_protocol")!==1)return false;
    const uid=s(lease,"agent_lite_primary_uid"),userId=s(lease,"agent_lite_primary_user_id");
    if(!safeId(uid)||!userId)return false;
    const [claim]=await read(tx,headers,[name("relay_poc_agent_sessions",uid)]);
    return s(claim,"firebase_uid")===uid&&s(claim,"agent_admin_user_id")===userId&&s(claim,"agent_instance_id")===primary;
  }
  function pickerRows(projection:LiteRelayDoc|null) {
    if(n(projection,"schema_version")!==4||s(projection,"presence_source")!=="ANDROID_SESSION_AUTHORITY")return null;
    const array=projection?.fields?.pickers;
    const rows=array&&"arrayValue" in array?(array.arrayValue.values||[]):[];
    return rows.slice(0,2000).flatMap(v=>{
      if(!("mapValue" in v))return [];
      const d={name:"",fields:v.mapValue.fields};
      if(s(d,"status")!=="PDA_READY"||!safeId(s(d,"user_id"))||!safeId(s(d,"firebase_uid")))return [];
      return [{user_id:s(d,"user_id"),firebase_uid:s(d,"firebase_uid"),generation:n(d,"session_generation"),
        employee_code:s(d,"employee_code"),display_name:s(d,"display_name"),contractor_name:s(d,"contractor_name"),
        app_version:s(d,"app_version"),login_at:s(d,"login_at"),device_seen_at:s(d,"device_seen_at")}];
    });
  }
  type Lock={target_user_id:string;call_id:string;sender_agent_id:string;sender_role:string;active:boolean;lock_until_ms:number};
  function locks(sync:LiteRelayDoc|null):Lock[]|null{
    if(!sync||n(sync,"schema_version")!==4)return null;
    try {
      const a=JSON.parse(s(sync,"calls_json")||"[]");
      if(!Array.isArray(a)||a.length>2000||a.some(x=>!x||typeof x.target_user_id!=="string"||
        typeof x.call_id!=="string"||typeof x.sender_agent_id!=="string"||typeof x.sender_role!=="string"||
        typeof x.active!=="boolean"||!Number.isFinite(x.lock_until_ms)))return null;
      return a.filter(x=>x.lock_until_ms>Date.now());
    }catch{return null;}
  }
  async function target(tx:string,headers:Record<string,string>,actor:AgentLiteRelayActor,userId:string,generation:number){
    const [session,projection]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid),name("picker_presence_projection","current")]);
    if(!current(session,actor))return null;
    const row=pickerRows(projection)?.find(x=>x.user_id===userId&&x.generation===generation);
    if(!row)return null;
    const controlName=name("picker_session_controls",row.firebase_uid);
    const [control]=await read(tx,headers,[controlName]);
    if(control&&(s(control,"firebase_uid")!==row.firebase_uid||s(control,"user_id")!==userId||n(control,"revoked_generation")>=generation))return null;
    return {row,control,controlName,session};
  }
  function patch(path:string,fields:Record<string,unknown>,previous:LiteRelayDoc|null,mask=true){
    return {update:{name:path,...document(fields)},currentDocument:previous?{updateTime:previous.updateTime}:{exists:false},
      ...(mask?{updateMask:{fieldPaths:Object.keys(fields)}}:{})};
  }
  async function writeAction(tx:string,headers:Record<string,string>,mark:()=>void,writes:unknown[]){
    try{
      const response=await fetch(endpoint+":commit",{method:"POST",headers,body:JSON.stringify({transaction:tx,writes})});
      if(!response.ok)return {status:"UNKNOWN"};
      mark();const receipt=await response.json() as {writeResults?:unknown[];commitTime?:string};
      return {status:receipt.writeResults?.length===writes.length&&receipt.commitTime?"OK":"UNKNOWN"};
    }catch{return {status:"UNKNOWN"};}
  }
  return {
    // E140 parity: list only active rate-limit locks; Lite never receives
    // raw documents, UID, strikes, request identifiers or general write rights.
    async lockedPickers(actor:AgentLiteRelayActor){
      if(!valid(actor))return {status:"INVALID",rows:[]};
      return withTransaction(async(tx,headers)=>{
        const [session]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid)]);
        if(!current(session,actor))return {status:"SESSION_REPLACED",rows:[]};
        const response=await fetch(endpoint+":runQuery",{method:"POST",headers,body:JSON.stringify({
          transaction:tx,structuredQuery:{from:[{collectionId:"relay_poc_rate_limits"}],
          where:{fieldFilter:{field:{fieldPath:"locked_until_ms"},op:"GREATER_THAN",value:{integerValue:String(Date.now())}}},
          limit:101}})});
        if(!response.ok)return {status:"UNAVAILABLE",rows:[]};
        const docs=await response.json() as Array<{document?:LiteRelayDoc}>;
        if(!Array.isArray(docs))return {status:"UNAVAILABLE",rows:[]};
        const locks=docs.flatMap(x=>x.document?[x.document]:[]);
        if(locks.length>100)return {status:"UNAVAILABLE",rows:[]};
        const rows=locks.flatMap(d=>{
          const key=d.name.slice((root+"/relay_poc_rate_limits/").length);
          const until=n(d,"locked_until_ms"),level=n(d,"lock_level"),user=s(d,"picker_user_id");
          if(!d.name.startsWith(root+"/relay_poc_rate_limits/")||!(/^[0-9a-f]{32}$/).test(key)||!user||
             !Number.isSafeInteger(until)||until<=Date.now()||!Number.isSafeInteger(level)||!d.updateTime)return [];
          return [{key,user_id:user,lock_level:level,locked_until_ms:until,update_time:d.updateTime}];
        });
        return {status:"OK",rows};
      });
    },
    async unlockPicker(actor:AgentLiteRelayActor,key:string,version:string){
      if(!valid(actor)||!(/^[0-9a-f]{32}$/).test(key)||!Number.isFinite(Date.parse(version)))return {status:"INVALID"};
      return withTransaction(async(tx,headers,mark)=>{
        const path=name("relay_poc_rate_limits",key);
        const [session,lock]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid),path]);
        if(!current(session,actor))return {status:"SESSION_REPLACED"};
        if(!lock||lock.updateTime!==version||!s(lock,"picker_user_id")||!s(lock,"picker_uid")||
           !Number.isSafeInteger(n(lock,"locked_until_ms"))||n(lock,"locked_until_ms")<=Date.now())return {status:"LOCK_CHANGED"};
        return writeAction(tx,headers,mark,[patch(path,{strike_count:0,strike_window_started_ms:0,lock_level:0,
          locked_until_ms:0,last_lock_at_ms:0,last_not_found_at_ms:0,last_request_id:"",updated_at_ms:Date.now()},lock)]);
      });
    },
    async roster(actor:AgentLiteRelayActor){
      if(!valid(actor))throw new Error("LITE_ACTOR_INVALID");
      return withTransaction(async(tx,headers)=>{
        const [session,projection,sync,roles]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid),name("picker_presence_projection","current"),name("relay_poc_coordination","agent_sync"),name("relay_poc_coordination","roles")]);
        if(!current(session,actor))return {status:"SESSION_REPLACED",rows:[]};
        const rows=pickerRows(projection),active=locks(sync);
        if(!rows||!active)return {status:"UNAVAILABLE",rows:[]};
        const calls=new Map(active.map(lock=>[lock.target_user_id,lock]));
        // Same agent_sync read, no additional HA query or candidate registration.
        const fleet: Array<Record<string,unknown>>=[];
        let fleetStatus="OK";
        try{
          const raw=JSON.parse(s(sync,"fleet_json")||"[]");
          if(!Array.isArray(raw)||raw.length>10)throw new Error("LITE_FLEET_INVALID");
          for(const item of raw){
            if(!item||typeof item.agent_instance_id!=="string"||!safeId(item.agent_instance_id)||
               item.agent_instance_id.startsWith("lite-")||typeof item.machine!=="string"||
               typeof item.version!=="string"||!["PRIMARY","STANDBY","DEEP_HIBERNATE"].includes(item.role))continue;
            const beat=Number(item.heartbeat_at_ms);
            fleet.push({row_kind:"STABLE",role:item.role,channel:"AGENT",display_name:item.machine.slice(0,160),
              app_version:item.version.slice(0,32),device_seen_at:Number.isSafeInteger(beat)&&beat>0&&beat<=Date.now()+30000?new Date(beat).toISOString():"",
              connection_status:"UNKNOWN",can_manage:false});
          }
        }catch{fleetStatus="UNAVAILABLE";}
        return {status:"OK",ready:await ready(roles,tx,headers),fleet_status:fleetStatus,agent_rows:fleet,
          rows:rows.map(({firebase_uid:_uid,...row})=>{
          const lock=calls.get(row.user_id);
          return {...row,row_kind:"PICKER",role:"PICKER",channel:"ANDROID",connection_status:"PDA_READY",can_manage:true,
            call_id:lock?.call_id||"",call_active:!!lock?.active,
            call_owned:!!lock&&lock.sender_agent_id===actor.instance,lock_until_ms:lock?.lock_until_ms||0};
        })};
      });
    },
    async target(actor:AgentLiteRelayActor,userId:string,generation:number){
      if(!valid(actor)||!safeId(userId)||!Number.isSafeInteger(generation)||generation<=0)return null;
      return withTransaction(async(tx,headers)=>(await target(tx,headers,actor,userId,generation))?.row||null);
    },
    // Commit the exact session verification before crossing into Core.
    // A replacement before this authorization point denies the action.
    // An admitted in-flight action binds only the observed PDA generation.
    async authorizeKick(actor:AgentLiteRelayActor,userId:string,generation:number){
      if(!valid(actor)||!safeId(userId)||!Number.isSafeInteger(generation)||generation<=0)return null;
      return withTransaction(async(tx,headers,mark)=>{
        const selected=await target(tx,headers,actor,userId,generation);
        if(!selected||!selected.session?.updateTime)return null;
        const [notification]=await read(tx,headers,[name("picker_notification_targets",userId)]);
        const result=await writeAction(tx,headers,mark,[{
          verify:name("relay_poc_agent_sessions",actor.uid),currentDocument:{updateTime:selected.session.updateTime}
        }]);
        if(result.status!=="OK")return null;
        return {...selected.row,notification_update_time:notification?.updateTime||""};
      });
    },
    async contact(actor:AgentLiteRelayActor,userId:string,generation:number,kind:"call"|"chat"|"end",requestId:string,message:string,expectedCall:string){
      if(!valid(actor)||!safeId(userId)||!Number.isSafeInteger(generation)||generation<=0||
        !/^lite-act-[0-9]{13}-[0-9a-f]{32}$/.test(requestId)||!["call","chat","end"].includes(kind)||
        message.length>200||(kind==="chat"&&!message.trim()))return {status:"INVALID"};
      const age=Date.now()-Number(requestId.split("-")[2]);
      if(!(age>=-30000&&age<=120000))return {status:"EXPIRED"};
      const key=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(actor.instance+"|"+requestId))))
        .slice(0,16).map(x=>x.toString(16).padStart(2,"0")).join("");
      const role=actor.role==="ADMIN"?"INVENTORY":"PICK_PACK";
      return withTransaction(async(tx,headers,mark)=>{
        const selected=await target(tx,headers,actor,userId,generation);
        if(!selected)return {status:"TARGET_OR_SESSION_CHANGED"};
        const {row,control,controlName}=selected;const now=Date.now();
        if(kind==="chat"){
          const alert="alert-"+key,alertName=name("picker_alerts",alert);
          const [old]=await read(tx,headers,[alertName]);
          if(old)return {status:s(old,"sender_agent_id")===actor.instance&&s(old,"target_user_id")===userId&&s(old,"message")===message.trim()?"OK":"CONFLICT"};
          const expires=now+1800000;
          return writeAction(tx,headers,mark,[
            patch(controlName,{firebase_uid:row.firebase_uid,user_id:userId,chat_id:alert,chat_command_type:"CHAT_MESSAGE",
              chat_message:message.trim(),chat_sender_user_id:actor.userId,chat_sender_agent_id:actor.instance,
              chat_sender_role:role,chat_created_at_ms:now,chat_expires_at_ms:expires},control),
            patch(alertName,{alert_id:alert,target_user_id:userId,command_type:"CHAT_MESSAGE",message:message.trim(),
              status:"PENDING",source:"AGENT_PICKER_CONTACT_V1",sender_user_id:actor.userId,sender_agent_id:actor.instance,expires_at_ms:expires},null,false)
          ]);
        }
        const activeName=name("picker_active_calls",userId),syncName=name("relay_poc_coordination","agent_sync");
        const [active,sync]=await read(tx,headers,[activeName,syncName]);
        const list=locks(sync);
        if(!list||!sync||!Number.isSafeInteger(n(sync,"version")))return {status:"UNAVAILABLE"};
        const previous=list.find(x=>x.target_user_id===userId);
        let lock:Lock,fields:Record<string,unknown>;
        if(kind==="call"){
          const call="call-"+key;
          if(s(active,"call_id")===call)return {status:s(active,"sender_agent_id")===actor.instance?"OK":"CONFLICT"};
          if((previous&&previous.lock_until_ms>now)||n(active,"lock_until_ms")>now)return {status:"CALL_LOCKED"};
          const text=role==="PICK_PACK"?"Vui lòng di chuyển về bàn chuyên viên Pick Pack để phối hợp xử lý công việc.":
            "Vui lòng di chuyển về bàn chuyên viên Inventory để phối hợp xử lý công việc.";
          lock={target_user_id:userId,call_id:call,sender_agent_id:actor.instance,sender_role:role,active:true,lock_until_ms:now+60000};
          fields={call_id:call,target_user_id:userId,command_type:"CALL_SPECIALIST",message:text,status:"ACTIVE",
            source:"AGENT_PICKER_ACTIVE_CALL_V2",sender_user_id:actor.userId,sender_agent_id:actor.instance,sender_role:role,
            created_at_ms:now,lock_until_ms:lock.lock_until_ms};
        }else{
          if(!active||!previous||!/^call-[0-9a-f]{32}$/.test(expectedCall)||s(active,"call_id")!==expectedCall||
            previous.call_id!==expectedCall||previous.sender_agent_id!==actor.instance||s(active,"sender_agent_id")!==actor.instance||
            s(active,"sender_user_id")!==actor.userId)return {status:"NOT_CALL_OWNER"};
          if(s(active,"status")==="RESOLVED")return {status:"OK"};
          if(s(active,"status")!=="ACTIVE")return {status:"TARGET_OR_SESSION_CHANGED"};
          lock={...previous,active:false};fields={status:"RESOLVED",resolved_by_user_id:actor.userId,resolved_by_agent_id:actor.instance,resolved_at_ms:now};
        }
        const next=list.filter(x=>x.target_user_id!==userId).concat(lock).sort((a,b)=>a.target_user_id.localeCompare(b.target_user_id));
        return writeAction(tx,headers,mark,[
          patch(activeName,fields,active,kind==="end"),
          patch(syncName,{calls_json:JSON.stringify(next),version:Math.max(n(sync,"version")+1,now),updated_at_ms:now},sync)
        ]);
      });
    },
    async readiness(actor:AgentLiteRelayActor){
      if(!valid(actor))throw new Error("LITE_ACTOR_INVALID");
      return withTransaction(async(tx,headers)=>{
        const [session,roles]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid),name("relay_poc_coordination","roles")]);
        if(!current(session,actor))return {status:"SESSION_REPLACED",ready:false};
        return {status:"OK",ready:await ready(roles,tx,headers)};
      });
    },
    async result(actor:AgentLiteRelayActor,id:string):Promise<LiteRelayResult>{
      if(!valid(actor)||!/^lite-[0-9]{13}-[0-9a-f]{32}$/.test(id))throw new Error("LITE_REQUEST_INVALID");
      return withTransaction(async(tx,headers)=>{
        const [session,job]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid),name("relay_poc_jobs",id)]);
        if(!current(session,actor))return {status:"SESSION_REPLACED"};
        return job&&owns(job,actor,id)?project(job,id):{status:"NOT_FOUND"};
      });
    },
    async submit(actor:AgentLiteRelayActor,id:string,suffix:string):Promise<LiteRelayResult>{
      if(!valid(actor)||!/^lite-[0-9]{13}-[0-9a-f]{32}$/.test(id)||!/^\d{3,20}$/.test(suffix))throw new Error("LITE_REQUEST_INVALID");
      return withTransaction(async(tx,headers,markCommitted)=>{
        const jobName=name("relay_poc_jobs",id);
        const [session,job,roles]=await read(tx,headers,[name("relay_poc_agent_sessions",actor.uid),jobName,name("relay_poc_coordination","roles")]);
        if(!current(session,actor))return {status:"SESSION_REPLACED"};
        if(job)return owns(job,actor,id)&&s(job,"suffix")===suffix?project(job,id):{status:"CONFLICT"};
        const age=Date.now()-Number(id.split("-")[1]);
        if(!(age>=-30000&&age<=120000))return {status:"REQUEST_EXPIRED",request_id:id};
        if(!await ready(roles,tx,headers))return {status:"NOT_READY",request_id:id};
        const fields=document({source:"AGENT_LITE_CONFIRM_V1",request_id:id,status:"PENDING",suffix,
          sender_uid:actor.uid,sender_user_id:actor.userId,sender_agent_instance_id:actor.instance,
          sender_employee_code:actor.employeeCode,sender_display_name:actor.displayName,
          client_sent_at_ms:Date.now(),recovery_protocol:1});
        try{
          const response=await fetch(endpoint+":commit",{method:"POST",headers,body:JSON.stringify({transaction:tx,writes:[
            {update:{name:jobName,...fields},currentDocument:{exists:false},updateTransforms:[{fieldPath:"created_at",setToServerValue:"REQUEST_TIME"}]}
          ]})});
          // Any uncertain response requires a same-ID lookup; never retry the write.
          if(!response.ok)return {status:"UNKNOWN",request_id:id};
          markCommitted();
          const receipt=await response.json() as {writeResults?:unknown[];commitTime?:string};
          if(receipt.writeResults?.length!==1||!receipt.commitTime)return {status:"UNKNOWN",request_id:id};
          return {status:"PENDING",request_id:id,suffix};
        }catch{return {status:"UNKNOWN",request_id:id};}
      });
    },
  };
}
