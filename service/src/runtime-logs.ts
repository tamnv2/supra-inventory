interface RuntimeLogsEnv {
  INVENTORY_CORE?: DurableObjectNamespace;
  GOOGLE_DRIVE_OAUTH_CLIENT_ID?: string;
  GOOGLE_DRIVE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN?: string;
  LOGS_FOLDER_ID?: string;
  LAUNCHER_LOGS_FOLDER_ID?: string;
  R2_LOG_ARCHIVE?: R2Bucket;
}

export type RuntimeLogActor = {
  user_id: string;
  employee_code: string | null;
  display_name: string;
  role: string;
};

export type RuntimeLogSource = "WEB" | "ANDROID" | "AGENT" | "MANAGER";
export type RuntimeLogSeverity = "INFO" | "ERROR";

type RuntimeLogBody = {
  source?: string;
  severity?: string;
  reason?: string;
  generated_at?: string;
  device?: Record<string, unknown>;
  payload?: unknown;
  bundle_id?: string;
  // R2 is an explicit capability rollout. Clients that omit this stay on the
  // legacy receipt path until their v2 parser is present.
  receipt_capabilities?: unknown;
  content_sha256?: string;
  boundary_id?: string;
  trace_id?: string;
  // Client-asserted original owner for immutable logs forwarded by a later
  // authenticated session on the same PDA. Never grants source-owner authority.
  origin_user_id?: string;
};

const SENSITIVE_KEY = /authorization|bearer|token|password|secret|private|credential|api.?key|refresh|cookie|signing|keystore|session/i;
const FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const RUNTIME_LOG_RETENTION_DAYS = 90;
const RETENTION_SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
let nextRetentionSweepAt = 0;
const dailyFolderCache = new Map<string, { id: string; expiresAt: number }>();
const DAILY_FOLDER_CACHE_MS = 6 * 60 * 60_000;

function vietnamDateKey(date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

function driveQueryEscape(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

export async function resolveRuntimeLogDailyFolder(
  env: RuntimeLogsEnv,
  token: string,
  archiveDate = new Date(),
): Promise<{ id: string; dateKey: string }> {
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID))
    throw new Error("LOGS_FOLDER_NOT_CONFIGURED");
  const dateKey = vietnamDateKey(archiveDate);
  const rootId = env.LOGS_FOLDER_ID;
  const cacheKey = `${rootId}:${dateKey}`;
  const cached = dailyFolderCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && FILE_ID_RE.test(cached.id))
    return { id: cached.id, dateKey };

  // D166: InventoryCore is the ONLY cross-provider folder authority.
  // No independent Worker/AppsScript create and no new periodic polling.
  const parentUrl = `https://inventory-core.internal/runtime-logs/day-folder?parent_id=${encodeURIComponent(rootId)}&day_vn=${encodeURIComponent(dateKey)}`;
  const authority = core(env);
  const existing = await authority.fetch(parentUrl);
  if (!existing.ok) throw new Error("LOG_DAY_AUTHORITY_UNAVAILABLE");
  const existingValue = await existing.json() as { folder_id?: string };
  if (FILE_ID_RE.test(String(existingValue.folder_id || ""))) {
    const id = String(existingValue.folder_id);
    dailyFolderCache.set(cacheKey, { id, expiresAt: Date.now() + DAILY_FOLDER_CACHE_MS });
    return { id, dateKey };
  }

  const claim = await authority.fetch("https://inventory-core.internal/runtime-logs/day-folder/lease", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parent_id: rootId, day_vn: dateKey }),
  });
  if (!claim.ok) throw new Error("LOG_DAY_LEASE_UNAVAILABLE");
  const lease = await claim.json() as { acquired?: boolean; nonce?: string; folder_id?: string };
  if (FILE_ID_RE.test(String(lease.folder_id || ""))) {
    const id = String(lease.folder_id);
    dailyFolderCache.set(cacheKey, { id, expiresAt: Date.now() + DAILY_FOLDER_CACHE_MS });
    return { id, dateKey };
  }
  if (!lease.acquired || !lease.nonce) throw new Error("LOG_DAY_PROVISIONING_IN_PROGRESS");

  try {
    const query = [
      `'${driveQueryEscape(rootId)}' in parents`,
      "trashed = false",
      "mimeType = 'application/vnd.google-apps.folder'",
      `name = '${driveQueryEscape(dateKey)}'`,
    ].join(" and ");
    const params = new URLSearchParams({
      q: query,
      orderBy: "createdTime asc",
      pageSize: "2",
      spaces: "drive",
      fields: "files(id,name,createdTime,appProperties)",
    });
    const listed = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (!listed.ok) throw new Error(`LOGS_DAILY_FOLDER_LIST_FAILED:${listed.status}`);
    const payload = await listed.json() as { files?: Array<{ id?: string }> };
    let id = String(payload.files?.[0]?.id || "");
    if (!FILE_ID_RE.test(id)) {
      const created = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,createdTime,appProperties", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          name: dateKey,
          parents: [rootId],
          mimeType: "application/vnd.google-apps.folder",
          appProperties: {
            project: "supra-inventory",
            kind: "runtime-log-day",
            archive_date: dateKey,
          },
        }),
      });
      const createdPayload = await created.json() as { id?: string };
      if (!created.ok || !FILE_ID_RE.test(String(createdPayload.id || "")))
        throw new Error(`LOGS_DAILY_FOLDER_CREATE_FAILED:${created.status}`);
      const createdId = String(createdPayload.id);
      // Existing historical folders are retained. Converge to the oldest
      // visible one without deleting/moving files under a separate authority.
      const converge = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
      if (!converge.ok) throw new Error(`LOGS_DAILY_FOLDER_CONVERGE_FAILED:${converge.status}`);
      const convergePayload = await converge.json() as { files?: Array<{ id?: string }> };
      id = String(convergePayload.files?.[0]?.id || createdId);
    }
    if (!FILE_ID_RE.test(id)) throw new Error("LOG_DAY_FOLDER_ID_INVALID");

    const commit = await authority.fetch("https://inventory-core.internal/runtime-logs/day-folder/commit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parent_id: rootId, day_vn: dateKey, nonce: lease.nonce, folder_id: id }),
    });
    if (!commit.ok) throw new Error("LOG_DAY_COMMIT_FAILED");
    const committed = await commit.json() as { committed?: boolean; folder_id?: string };
    if (!committed.committed || String(committed.folder_id || "") !== id)
      throw new Error("LOG_DAY_COMMIT_VERIFY_FAILED");
    dailyFolderCache.set(cacheKey, { id, expiresAt: Date.now() + DAILY_FOLDER_CACHE_MS });
    return { id, dateKey };
  } catch (error) {
    await authority.fetch("https://inventory-core.internal/runtime-logs/day-folder/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parent_id: rootId, day_vn: dateKey, nonce: lease.nonce }),
    }).catch(() => undefined);
    throw error;
  }
}

/** Authenticated Agent/App Script path shares exactly the same Worker authority. */
export async function resolveRuntimeLogDayForAgent(
  env: RuntimeLogsEnv,
): Promise<{ id: string; dateKey: string }> {
  // Apps Script creates log files with its own DriveApp identity. The Worker
  // must not require its separate Google OAuth identity to read an already
  // committed canonical day folder from InventoryCore.
  const rootId = String(env.LOGS_FOLDER_ID || "");
  if (!FILE_ID_RE.test(rootId)) throw new Error("LOGS_FOLDER_NOT_CONFIGURED");
  const dateKey = vietnamDateKey();
  const cacheKey = `${rootId}:${dateKey}`;
  const cached = dailyFolderCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && FILE_ID_RE.test(cached.id))
    return { id: cached.id, dateKey };

  const authority = core(env);
  const existing = await authority.fetch(
    `https://inventory-core.internal/runtime-logs/day-folder?parent_id=${encodeURIComponent(rootId)}&day_vn=${encodeURIComponent(dateKey)}`,
  );
  if (!existing.ok) throw new Error("LOG_DAY_AUTHORITY_UNAVAILABLE");
  const row = await existing.json() as { folder_id?: string };
  if (FILE_ID_RE.test(String(row.folder_id || ""))) {
    const id = String(row.folder_id);
    dailyFolderCache.set(cacheKey, { id, expiresAt: Date.now() + DAILY_FOLDER_CACHE_MS });
    return { id, dateKey };
  }

  // If no canonical day exists, only the existing Worker may provision it.
  // Do not let Apps Script invent an independent folder.
  const token = await refreshGoogleAccessToken(env);
  return resolveRuntimeLogDailyFolder(env, token, new Date());
}

/** Manual, read-only preflight for the existing registered log archive.
 * Does not create folders or upload test files; no IDs, URLs, OAuth material
 * or Google error response bodies are returned to the caller. */
export async function probeRuntimeLogArchiveDestination(env: RuntimeLogsEnv): Promise<{
  oauth: string;
  root: string;
  canonical_day: string;
  archive_date: string;
}> {
  const archiveDate = vietnamDateKey();
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) {
    return { oauth: "NOT_CHECKED", root: "NOT_CONFIGURED", canonical_day: "NOT_CHECKED", archive_date: archiveDate };
  }
  let token: string;
  try {
    token = await refreshGoogleAccessToken(env);
  } catch (error) {
    // Google OAuth error codes are public enums. Never expose provider
    // error_description or raw upstream response in this read-only diagnostic.
    const message = error instanceof Error ? error.message : "";
    const match = /^LOGS_OAUTH_FAILED:(invalid_grant|invalid_client|unauthorized_client|invalid_scope|access_denied|temporarily_unavailable)$/.exec(message);
    const oauth = match ? "FAILED_" + match[1].toUpperCase()
      : message === "LOGS_OAUTH_NOT_CONFIGURED" ? "NOT_CONFIGURED" : "UNAVAILABLE";
    return { oauth, root: "NOT_CHECKED", canonical_day: "NOT_CHECKED", archive_date: archiveDate };
  }
  const readFolder = async (id: string): Promise<{
    status: string; writable: boolean; parents: string[];
  }> => {
    try {
      const response = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,mimeType,parents,capabilities%2FcanAddChildren`,
        {
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
          signal: AbortSignal.timeout(9000),
        },
      );
      if (!response.ok) return { status: `HTTP_${response.status}`, writable: false, parents: [] };
      const folder = await response.json() as {
        mimeType?: string; parents?: string[]; capabilities?: { canAddChildren?: boolean };
      };
      if (folder.mimeType !== "application/vnd.google-apps.folder")
        return { status: "NOT_A_FOLDER", writable: false, parents: [] };
      return {
        status: folder.capabilities?.canAddChildren === true ? "WRITABLE" : "WRITE_NOT_CONFIRMED",
        writable: folder.capabilities?.canAddChildren === true,
        parents: Array.isArray(folder.parents) ? folder.parents : [],
      };
    } catch {
      return { status: "CHECK_UNAVAILABLE", writable: false, parents: [] };
    }
  };
  const root = await readFolder(env.LOGS_FOLDER_ID);
  if (root.status.startsWith("HTTP_") || root.status === "NOT_A_FOLDER" || root.status === "CHECK_UNAVAILABLE") {
    return { oauth: "AVAILABLE", root: root.status, canonical_day: "NOT_CHECKED", archive_date: archiveDate };
  }
  try {
    // Read canonical state only. The normal upload path owns provisioning.
    const response = await core(env).fetch(
      `https://inventory-core.internal/runtime-logs/day-folder?parent_id=${encodeURIComponent(env.LOGS_FOLDER_ID)}&day_vn=${encodeURIComponent(archiveDate)}`,
    );
    if (!response.ok) return { oauth: "AVAILABLE", root: root.status, canonical_day: `CORE_HTTP_${response.status}`, archive_date: archiveDate };
    const row = await response.json() as { folder_id?: string; provisioning_in_progress?: boolean };
    const dayId = String(row.folder_id || "");
    if (!FILE_ID_RE.test(dayId)) {
      return {
        oauth: "AVAILABLE", root: root.status,
        canonical_day: row.provisioning_in_progress ? "PROVISIONING" : "NOT_PROVISIONED",
        archive_date: archiveDate,
      };
    }
    const daily = await readFolder(dayId);
    return {
      oauth: "AVAILABLE", root: root.status,
      canonical_day: daily.writable && daily.parents.includes(env.LOGS_FOLDER_ID)
        ? "WRITABLE" : daily.writable ? "WRONG_PARENT" : daily.status,
      archive_date: archiveDate,
    };
  } catch {
    return { oauth: "AVAILABLE", root: root.status, canonical_day: "CORE_CHECK_UNAVAILABLE", archive_date: archiveDate };
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Bytes(value: Uint8Array): Promise<string> {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function archiveRuntimeLogToR2(env: RuntimeLogsEnv, file: Record<string, unknown>, source: RuntimeLogSource, actorId: string, bundleId: string, clientContentSha256: string, content: string): Promise<{ objectKey: string; sha256: string; compressedSha256: string } | null> {
  if (!env.R2_LOG_ARCHIVE) return null;
  const logId = String(file.log_id || "");
  const objectKey = `v2/${source}/${bundleId}.json.gz`;
  const sha256 = await sha256Hex(content);
  const compressed = new Uint8Array(await new Response(new Blob([content]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  const compressedSha256 = await sha256Bytes(compressed);
  let object = await env.R2_LOG_ARCHIVE.head(objectKey);
  if (!object) {
    await env.R2_LOG_ARCHIVE.put(objectKey, compressed, { onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json", contentEncoding: "gzip" }, customMetadata: { schema_version: "2", sha256, compressed_sha256: compressedSha256, bundle_id: bundleId } });
    object = await env.R2_LOG_ARCHIVE.head(objectKey);
  }
  if (!object || object.customMetadata?.sha256 !== sha256 || object.customMetadata?.compressed_sha256 !== compressedSha256) throw new Error("R2_ARCHIVE_IDENTITY_CONFLICT");
  const readback = await env.R2_LOG_ARCHIVE.get(objectKey);
  if (!readback) throw new Error("R2_ARCHIVE_READBACK_MISSING");
  const inflated = await new Response(readback.body.pipeThrough(new DecompressionStream("gzip"))).text();
  if (await sha256Hex(inflated) !== sha256) throw new Error("R2_ARCHIVE_READBACK_HASH_MISMATCH");
  const marked = await core(env).fetch("https://inventory-core.internal/runtime-logs/mark-r2", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      log_id: logId, object_key: objectKey, sha256, compressed_sha256: compressedSha256,
      source, actor_id: actorId, bundle_id: bundleId, client_content_sha256: clientContentSha256,
    }),
  });
  if (!marked.ok) throw new Error("R2_ARCHIVE_RECEIPT_FAILED");
  return { objectKey, sha256, compressedSha256 };
}

async function markR2Retryable(env: RuntimeLogsEnv, logId: string, error: unknown): Promise<void> {
  if (!/^local_[a-f0-9]{32}$/.test(logId)) return;
  const code = error instanceof Error ? error.message : "R2_ARCHIVE_FAILED";
  await core(env).fetch("https://inventory-core.internal/runtime-logs/mark-r2-failed", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ log_id: logId, error: code.slice(0, 160) }),
  }).catch(() => undefined);
}

type R2RetryCandidate = {
  log_id?: unknown;
  content?: unknown;
  source?: unknown;
  actor_id?: unknown;
  bundle_id?: unknown;
  client_content_sha256?: unknown;
};

/** Reconcile only the R2-capable receipt stream. This never reads Drive or
 * OAuth state, and Core alone controls which due, actor-bound rows are exposed. */
export async function reconcileR2RuntimeLogArchives(
  env: RuntimeLogsEnv,
  limit = 20,
): Promise<{ pending: number; synced: number; failed: number }> {
  if (!env.INVENTORY_CORE || !env.R2_LOG_ARCHIVE) return { pending: 0, synced: 0, failed: 0 };
  const bounded = Math.max(1, Math.min(50, Math.trunc(limit || 20)));
  const response = await core(env).fetch(`https://inventory-core.internal/runtime-logs/r2-retry-candidates?limit=${bounded}`);
  if (!response.ok) throw new Error(`R2_RETRY_CANDIDATES_FAILED:${response.status}`);
  const payload = await response.json() as { items?: R2RetryCandidate[] };
  const items = Array.isArray(payload.items) ? payload.items : [];
  let synced = 0;
  let failed = 0;
  for (const item of items) {
    const logId = String(item.log_id || "");
    const source = String(item.source || "");
    const actorId = String(item.actor_id || "");
    const bundleId = String(item.bundle_id || "");
    const clientContentSha256 = String(item.client_content_sha256 || "");
    const content = String(item.content || "");
    if (!/^local_[a-f0-9]{32}$/.test(logId) || !/^(?:WEB|ANDROID|AGENT)$/.test(source) || !actorId
      || !/^[a-f0-9]{32,64}$/.test(bundleId) || !/^[a-f0-9]{64}$/.test(clientContentSha256) || !content) {
      await markR2Retryable(env, logId, "R2_RETRY_CANDIDATE_INVALID");
      failed += 1;
      continue;
    }
    try {
      const result = await archiveRuntimeLogToR2(env, { log_id: logId }, source as RuntimeLogSource, actorId, bundleId, clientContentSha256, content);
      if (!result) throw new Error("R2_ARCHIVE_NOT_CONFIGURED");
      synced += 1;
    } catch (error) {
      await markR2Retryable(env, logId, error);
      failed += 1;
    }
  }
  return { pending: items.length, synced, failed };
}

type R2RetentionCandidate = { log_id?: unknown; object_key?: unknown; sha256?: unknown };

/** Retention remains a two-phase R2-only action. The Core candidate is already
 * terminal, policy-eligible and not held. Delete R2 first, then acknowledge the
 * exact identity to Core. A repeat after a successful delete is idempotent. */
export async function reconcileR2RuntimeLogRetention(
  env: RuntimeLogsEnv,
  now = new Date().toISOString(),
): Promise<{ candidates: number; deleted: number; failed: number }> {
  if (!env.INVENTORY_CORE || !env.R2_LOG_ARCHIVE) return { candidates: 0, deleted: 0, failed: 0 };
  const candidatesResponse = await core(env).fetch(
    `https://inventory-core.internal/runtime-logs/r2-retention-candidates?now=${encodeURIComponent(now)}`,
  );
  if (!candidatesResponse.ok) throw new Error(`R2_RETENTION_CANDIDATES_FAILED:${candidatesResponse.status}`);
  const payload = await candidatesResponse.json() as { items?: R2RetentionCandidate[] };
  const items = Array.isArray(payload.items) ? payload.items : [];
  let deleted = 0;
  let failed = 0;
  for (const item of items) {
    const logId = String(item.log_id || "");
    const objectKey = String(item.object_key || "");
    const sha256 = String(item.sha256 || "").toLowerCase();
    if (!/^local_[a-f0-9]{32}$/.test(logId) || !/^v2\/[A-Z]+\/[a-f0-9]{32,64}\.json\.gz$/.test(objectKey) || !/^[a-f0-9]{64}$/.test(sha256)) {
      failed += 1;
      continue;
    }
    try {
      const head = await env.R2_LOG_ARCHIVE.head(objectKey);
      // A missing object is a safe idempotent repeat only after Core has selected
      // this exact expired identity. A present object must prove the same payload.
      if (head && head.customMetadata?.sha256 !== sha256) throw new Error("R2_RETENTION_IDENTITY_CONFLICT");
      if (head) await env.R2_LOG_ARCHIVE.delete(objectKey);
      const receipt = await core(env).fetch("https://inventory-core.internal/runtime-logs/r2-retention-deleted", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ log_id: logId, object_key: objectKey, sha256 }),
      });
      if (!receipt.ok) throw new Error(`R2_RETENTION_RECEIPT_FAILED:${receipt.status}`);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  return { candidates: items.length, deleted, failed };
}

async function archiveIdentityFromEnvelope(content: string, fallbackLogId: string): Promise<{
  archiveId: string;
  bundleId: string;
  boundaryId: string;
}> {
  let bundleId = "";
  let boundaryId = "";
  let source = "";
  let actorId = "";
  let deviceId = "";
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const rawBundle = String(parsed.bundle_id || "").trim().toLowerCase();
    if (/^[a-f0-9]{32,64}$/.test(rawBundle)) bundleId = rawBundle;
    const rawBoundary = String(parsed.boundary_id || "").trim();
    if (/^[A-Za-z0-9._:-]{1,180}$/.test(rawBoundary)) boundaryId = rawBoundary;
    source = String(parsed.source || "").trim().toUpperCase();
    const actor = parsed.actor && typeof parsed.actor === "object" ? parsed.actor as Record<string, unknown> : {};
    const device = parsed.device && typeof parsed.device === "object" ? parsed.device as Record<string, unknown> : {};
    actorId = String(actor.user_id || "").trim();
    deviceId = String(device.device_id || device.id || device.model || device.label || "").trim();
  } catch {
    // Legacy payloads use local buffer identity only.
  }
  const logicalBoundary = boundaryId
    ? await sha256Hex(`${source}|${actorId}|${deviceId}|${boundaryId}`)
    : "";
  return {
    archiveId: bundleId
      ? `bundle:${bundleId}`
      : logicalBoundary
        ? `boundary:${logicalBoundary}`
        : `runtime:${fallbackLogId}`,
    bundleId,
    boundaryId,
  };
}

async function findArchivedByIdentity(
  folderId: string,
  token: string,
  archiveId: string,
): Promise<Record<string, unknown> | null> {
  const query = [
    `'${driveQueryEscape(folderId)}' in parents`,
    "trashed = false",
    `appProperties has { key='archive_id' and value='${driveQueryEscape(archiveId)}' }`,
  ].join(" and ");
  const params = new URLSearchParams({
    q: query,
    orderBy: "createdTime desc",
    pageSize: "1",
    spaces: "drive",
    fields: "files(id,name,createdTime,size,appProperties)",
  });
  const response = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!response.ok) throw new Error(`LOGS_ARCHIVE_IDENTITY_LOOKUP_FAILED:${response.status}`);
  const payload = await response.json() as { files?: Array<Record<string, unknown>> };
  return payload.files?.[0] || null;
}

async function findArchivedByFilename(
  folderId: string,
  token: string,
  filename: string,
): Promise<Record<string, unknown> | null> {
  const query = [
    `'${driveQueryEscape(folderId)}' in parents`,
    "trashed = false",
    `name = '${driveQueryEscape(filename)}'`,
  ].join(" and ");
  const params = new URLSearchParams({
    q: query,
    orderBy: "createdTime desc",
    pageSize: "1",
    spaces: "drive",
    fields: "files(id,name,createdTime,size,appProperties)",
  });
  const response = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!response.ok) throw new Error(`LOGS_FILENAME_LOOKUP_FAILED:${response.status}`);
  const payload = await response.json() as { files?: Array<Record<string, unknown>> };
  return payload.files?.[0] || null;
}

async function maybeCleanupRuntimeLogs(env: RuntimeLogsEnv, token: string): Promise<void> {
  const now = Date.now();
  if (now < nextRetentionSweepAt) return;
  nextRetentionSweepAt = now + RETENTION_SWEEP_INTERVAL_MS;
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) return;

  const cutoff = new Date(now - RUNTIME_LOG_RETENTION_DAYS * 86_400_000).toISOString();
  const params = new URLSearchParams({
    q: `'${env.LOGS_FOLDER_ID}' in parents and trashed = false and createdTime < '${cutoff}'`,
    orderBy: "createdTime asc",
    pageSize: "100",
    spaces: "drive",
    fields: "files(id,name,createdTime)",
  });
  const response = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!response.ok) throw new Error(`LOGS_RETENTION_LIST_FAILED:${response.status}`);
  const payload = await response.json() as { files?: Array<{ id?: string }> };
  for (const file of payload.files || []) {
    const id = String(file.id || "");
    if (!FILE_ID_RE.test(id)) continue;
    const deletion = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!deletion.ok && deletion.status !== 404) {
      throw new Error(`LOGS_RETENTION_DELETE_FAILED:${deletion.status}`);
    }
  }
}


function scrubText(value: string): string {
  let next = value.slice(0, 2_000);
  next = next.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]");
  next = next.replace(/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/gi, "Bearer [REDACTED]");
  next = next.replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_JWT]");
  return next;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED_DEPTH]";
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.slice(0, 240).map((item) => sanitize(item, depth + 1));
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 140)) {
      output[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : sanitize(item, depth + 1);
    }
    return output;
  }
  return scrubText(String(value));
}

function normalizeSource(value: unknown): RuntimeLogSource {
  const source = String(value || "").toUpperCase();
  return source === "ANDROID" || source === "AGENT" || source === "MANAGER" ? source : "WEB";
}

function normalizeSeverity(value: unknown): RuntimeLogSeverity {
  return String(value || "").toUpperCase() === "ERROR" ? "ERROR" : "INFO";
}

function runtimeLogKind(reasonValue: unknown, severity: RuntimeLogSeverity): "scheduled" | "manual" | "error" | "crash" | "logout" | "support" {
  const reason = String(reasonValue || "").trim().toLowerCase();
  if (reason.includes("crash") || reason.includes("fatal") || reason.includes("uncaught")) return "crash";
  if (severity === "ERROR") return "error";
  if (reason === "session_end_logout") return "logout";
  if (reason === "global_support_request") return "support";
  if (reason.includes("manual")) return "manual";
  return "scheduled";
}

function safeSlug(value: unknown, fallback: string): string {
  const slug = String(value || "")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .toLowerCase();
  return slug || fallback;
}

function vietnamStamp(input?: string): string {
  const date = input && Number.isFinite(Date.parse(input)) ? new Date(input) : new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return `${pick("year")}${pick("month")}${pick("day")}_${pick("hour")}${pick("minute")}${pick("second")}`;
}

function core(env: RuntimeLogsEnv): DurableObjectStub {
  if (!env.INVENTORY_CORE) throw new Error("LOGS_BUFFER_NOT_CONFIGURED");
  return env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName("inventory-core"));
}

async function refreshGoogleAccessToken(env: RuntimeLogsEnv): Promise<string> {
  if (!env.GOOGLE_DRIVE_OAUTH_CLIENT_ID || !env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET || !env.GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN) {
    throw new Error("LOGS_OAUTH_NOT_CONFIGURED");
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_DRIVE_OAUTH_CLIENT_ID,
      client_secret: env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET,
      refresh_token: env.GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });
  const payload = (await response.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!response.ok || !payload.access_token) {
    const oauthError = /^[a-z_]{3,40}$/.test(String(payload.error || ""))
      ? String(payload.error) : "upstream_rejected";
    throw new Error(`LOGS_OAUTH_FAILED:${oauthError}`);
  }
  return payload.access_token;
}

// Manual ROOT-only preflight: use the SAME OAuth refresh token and target
// folder as archive writes, without writing files or exposing credentials.
export async function probeLauncherArchiveFolder(env: RuntimeLogsEnv): Promise<{
  status: string;
  can_add_children: boolean | null;
  folder_url?: string;
}> {
  const folderId = (await launcherFolderFromCore(env).catch(() => "")) || env.LAUNCHER_LOGS_FOLDER_ID || "";
  if (!FILE_ID_RE.test(folderId)) return { status: "FOLDER_NOT_CONFIGURED", can_add_children: null };
  let token: string;
  try {
    token = await refreshGoogleAccessToken(env);
  } catch {
    return { status: "GOOGLE_OAUTH_UNAVAILABLE", can_add_children: null };
  }
  try {
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,mimeType,capabilities%2FcanAddChildren`,
      {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(9000),
      },
    );
    if (!response.ok) {
      return { status: `DRIVE_FOLDER_HTTP_${response.status}`, can_add_children: null };
    }
    const folder = await response.json() as {
      mimeType?: string;
      capabilities?: { canAddChildren?: boolean };
    };
    if (folder.mimeType !== "application/vnd.google-apps.folder") {
      return { status: "DRIVE_TARGET_NOT_FOLDER", can_add_children: null };
    }
    return {
      status: folder.capabilities?.canAddChildren === true ? "ACCESSIBLE_WRITABLE" : "ACCESSIBLE_WRITE_NOT_CONFIRMED",
      can_add_children: folder.capabilities?.canAddChildren === true,
      folder_url: `https://drive.google.com/drive/folders/${folderId}`,
    };
  } catch {
    return { status: "DRIVE_FOLDER_CHECK_UNAVAILABLE", can_add_children: null };
  }
}

const MANAGED_LAUNCHER_FOLDER_NAME = "SUPRA Launcher Logs Beta - Worker Managed";
let launcherManagedFolderCache = { id: "", expiresAt: 0 };
let launcherProvisionNextAttemptAt = 0;

async function launcherFolderFromCore(env: RuntimeLogsEnv): Promise<string> {
  if (!env.INVENTORY_CORE) return "";
  const now = Date.now();
  if (launcherManagedFolderCache.expiresAt > now) return launcherManagedFolderCache.id;
  const result = await core(env).fetch("https://inventory-core.internal/runtime-logs/launcher-folder");
  if (!result.ok) throw new Error("LAUNCHER_FOLDER_CORE_UNAVAILABLE");
  const payload = await result.json() as { folder_id?: string };
  const id = String(payload.folder_id || "");
  launcherManagedFolderCache = { id: FILE_ID_RE.test(id) ? id : "", expiresAt: now + (id ? 10 * 60_000 : 20_000) };
  return launcherManagedFolderCache.id;
}

/**
 * Repair the manually-created Drive folder 404 without broadening OAuth scopes.
 * Provision inside the existing authorized Google user's My Drive root, then
 * persist one canonical ID in InventoryCore before changing archive targets.
 * Only run from the existing 5-minute scheduled maintenance.
 */
export async function ensureLauncherLogsDestination(env: RuntimeLogsEnv): Promise<void> {
  if (!env.INVENTORY_CORE || Date.now() < launcherProvisionNextAttemptAt) return;
  let claimNonce = "";
  try {
    if (await launcherFolderFromCore(env)) {
      launcherProvisionNextAttemptAt = Date.now() + 6 * 60 * 60_000;
      return;
    }
    const lease = await core(env).fetch("https://inventory-core.internal/runtime-logs/launcher-folder/lease", {
      method: "POST",
    });
    if (!lease.ok) throw new Error("LAUNCHER_FOLDER_LEASE_FAILED");
    const claim = await lease.json() as { acquired?: boolean; nonce?: string; folder_id?: string };
    if (!claim.acquired || !claim.nonce) {
      launcherProvisionNextAttemptAt = Date.now() + 5 * 60_000;
      return;
    }
    claimNonce = claim.nonce;
    const token = await refreshGoogleAccessToken(env);
    const query = new URLSearchParams({
      q: `name = '${driveQueryEscape(MANAGED_LAUNCHER_FOLDER_NAME)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      spaces: "drive",
      orderBy: "createdTime asc",
      pageSize: "10",
      fields: "files(id,name,mimeType,createdTime,capabilities/canAddChildren)",
    });
    const listed = await fetch(`https://www.googleapis.com/drive/v3/files?${query}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (!listed.ok) throw new Error(`LAUNCHER_FOLDER_LIST_HTTP_${listed.status}`);
    const candidates = await listed.json() as { files?: Array<{ id?: string; capabilities?: {canAddChildren?: boolean} }> };
    let folderId = (candidates.files || []).find(f => FILE_ID_RE.test(String(f.id || ""))
      && f.capabilities?.canAddChildren === true)?.id || "";
    if (!folderId) {
      const created = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,mimeType,capabilities/canAddChildren", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        // No parents: OAuth-created folder is visible and writable with drive.file
        // while the existing manually-created folder remains untouched.
        body: JSON.stringify({
          name: MANAGED_LAUNCHER_FOLDER_NAME,
          mimeType: "application/vnd.google-apps.folder",
          appProperties: { project: "supra-inventory", scope: "launcher-logs-beta", created_by: "worker-oauth" },
        }),
      });
      const data = await created.json().catch(() => ({})) as { id?: string };
      if (!created.ok || !FILE_ID_RE.test(String(data.id || ""))) {
        throw new Error(`LAUNCHER_FOLDER_CREATE_HTTP_${created.status}`);
      }
      folderId = String(data.id);
    }
    // A real write+read-back proves the Worker can archive child files.
    // Clearly NOT an actual PDA log, so it does not pollute Launcher counters.
    const body = JSON.stringify({
      type: "launcher_service_drive_transport_probe",
      generated_at: new Date().toISOString(),
      note: "Worker-to-Drive connectivity proof only; NOT a PDA diagnostic log",
    });
    const boundary = "launcher_archive_check_" + crypto.randomUUID().replaceAll("-", "");
    const metadata = JSON.stringify({
      name: "_SERVICE_ARCHIVE_CHECK.json", parents: [folderId], mimeType: "application/json",
      appProperties: { kind: "launcher-service-archive-check" },
    });
    const multipart = [
      `--${boundary}`, "Content-Type: application/json; charset=UTF-8", "",
      metadata, `--${boundary}`, "Content-Type: application/json; charset=UTF-8", "",
      body, `--${boundary}--`, "",
    ].join("\r\n");
    const uploaded = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,parents",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": `multipart/related; boundary=${boundary}` },
        body: multipart,
      },
    );
    const archive = await uploaded.json().catch(() => ({})) as {id?: string; parents?: string[]};
    if (!uploaded.ok || !archive.id || !(archive.parents || []).includes(folderId)) {
      throw new Error(`LAUNCHER_FOLDER_ARCHIVE_CHECK_HTTP_${uploaded.status}`);
    }
    const confirmed = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(archive.id)}?fields=id,parents`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!confirmed.ok) throw new Error(`LAUNCHER_FOLDER_VERIFY_HTTP_${confirmed.status}`);
    const verified = await confirmed.json() as { id?: string; parents?: string[] };
    if (verified.id !== archive.id || !(verified.parents || []).includes(folderId)) {
      throw new Error("LAUNCHER_FOLDER_ARCHIVE_READBACK_MISMATCH");
    }
    const commit = await core(env).fetch("https://inventory-core.internal/runtime-logs/launcher-folder/commit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce: claim.nonce, folder_id: folderId }),
    });
    if (!commit.ok) throw new Error(`LAUNCHER_FOLDER_COMMIT_HTTP_${commit.status}`);
    launcherManagedFolderCache = { id: folderId, expiresAt: Date.now() + 10 * 60_000 };
    launcherProvisionNextAttemptAt = Date.now() + 6 * 60 * 60_000;
    console.log("launcher_drive_folder_recovery=PASS smoke_archive=VERIFIED");
  } catch (error) {
    launcherProvisionNextAttemptAt = Date.now() + 5 * 60_000;
    const raw = error instanceof Error ? error.message : "unknown";
    const safe = /^LAUNCHER_FOLDER_[A-Z_]+(?:_HTTP_[0-9]{3})?$/.test(raw)
      ? raw : "LAUNCHER_FOLDER_UNEXPECTED_FAILURE";
    if (claimNonce) {
      await core(env).fetch("https://inventory-core.internal/runtime-logs/launcher-folder/failure", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nonce: claimNonce, error: safe }),
      }).catch(() => undefined);
    }
    console.error("launcher_drive_folder_recovery=FAILED", safe);
  }
}

function archiveErrorCode(error: unknown): string {
  const raw = error instanceof Error ? error.message : "drive_sync_failed";
  return scrubText(raw).slice(0, 300);
}

async function markDriveState(
  env: RuntimeLogsEnv,
  logId: string,
  driveFileId = "",
  error = "",
): Promise<void> {
  if (!logId) throw new Error("LOGS_MARK_DRIVE_ID_MISSING");
  await core(env).fetch("https://inventory-core.internal/runtime-logs/mark-drive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      log_id: logId,
      drive_file_id: driveFileId,
      error,
    }),
  }).then(async (response) => {
    if (!response.ok) throw new Error("LOGS_MARK_DRIVE_HTTP_" + response.status);
    const result = await response.json() as { status?: string; committed?: boolean };
    if (result.status !== "marked" || result.committed !== true) throw new Error("LOGS_MARK_DRIVE_UNCONFIRMED");
  });
}

function logEnvelope(actor: RuntimeLogActor, body: RuntimeLogBody): {
  source: RuntimeLogSource;
  severity: RuntimeLogSeverity;
  filename: string;
  generatedAt: string;
  receivedAt: string;
  content: string;
  bundleId: string;
  boundaryId: string;
  traceId: string;
  clientContentSha256: string;
  archiveReceiptV2: boolean;
} {
  const source = normalizeSource(body.source);
  const severity = normalizeSeverity(body.severity);
  const generatedAt = body.generated_at && Number.isFinite(Date.parse(body.generated_at))
    ? new Date(body.generated_at).toISOString()
    : new Date().toISOString();
  const receivedAt = new Date().toISOString();
  const device = sanitize(body.device || {}) as Record<string, unknown>;
  const deviceSlug = safeSlug(device.device_id || device.id || device.model || device.label, source.toLowerCase());
  const suppliedBundleId = String(body.bundle_id || "").trim().toLowerCase();
  const bundleId = /^[a-f0-9]{32,64}$/.test(suppliedBundleId)
    ? suppliedBundleId
    : crypto.randomUUID().replaceAll("-", "");
  const suppliedBoundaryId = String(body.boundary_id || "").trim();
  const boundaryId = /^[A-Za-z0-9._:-]{1,180}$/.test(suppliedBoundaryId) ? suppliedBoundaryId : "";
  const suppliedTraceId = String(body.trace_id || "").trim();
  const traceId = /^[A-Za-z0-9._:-]{1,180}$/.test(suppliedTraceId) ? suppliedTraceId : "";
  const clientContentSha256 = String(body.content_sha256 || "").trim().toLowerCase();
  const archiveReceiptV2 = Array.isArray(body.receipt_capabilities)
    && body.receipt_capabilities.includes("archive_receipt_v2")
    && /^[a-f0-9]{64}$/.test(clientContentSha256);

  const kind = runtimeLogKind(body.reason, severity);
  const filename = `${kind}_${source.toLowerCase()}_${deviceSlug}_${vietnamStamp(generatedAt)}_${bundleId.slice(0, 12)}.json`;

  const envelope: Record<string, unknown> = {
    format: "supra-inventory-runtime-log-v2",
    schema_version: 2,
    bundle_id: bundleId || null,
    boundary_id: boundaryId || null,
    trace_id: traceId || null,
    generated_at: generatedAt,
    received_at: receivedAt,
    source,
    severity,
    reason: scrubText(String(body.reason || (severity === "ERROR" ? "error" : "scheduled"))),
    // The authenticated submitter remains the authority for this upload.
    // A previous session's asserted origin is evidence metadata, not RBAC.
    log_origin: source === "ANDROID" && typeof body.origin_user_id === "string" &&
      /^(?:session_end_logout|scheduled_)/.test(String(body.reason || ""))
      ? { user_id_claim: scrubText(body.origin_user_id).slice(0, 128),
          verified: body.origin_user_id === actor.user_id, provenance: "CLIENT_SEALED" }
      : null,
    actor: {
      user_id: scrubText(actor.user_id),
      employee_code: actor.employee_code ? scrubText(actor.employee_code) : null,
      display_name: scrubText(actor.display_name),
      role: scrubText(actor.role),
    },
    device,
    payload: sanitize(body.payload),
    redaction: {
      sensitive_keys: "REDACTED",
      max_depth: 8,
      max_array_items: 240,
      max_object_keys: 140,
      max_string_chars: 2000,
      max_file_chars: 192000,
    },
  };

  let content = JSON.stringify(envelope, null, 2);
  if (content.length > 192_000) {
    envelope.payload = {
      truncated: true,
      excerpt: scrubText(JSON.stringify(sanitize(body.payload)).slice(0, 160_000)),
    };
    content = JSON.stringify(envelope, null, 2);
    if (content.length > 192_000) {
      envelope.payload = { truncated: true, excerpt: "[TRUNCATED_LOG_PAYLOAD]" };
      content = JSON.stringify(envelope, null, 2);
    }
  }
  return { source, severity, filename, generatedAt, receivedAt, content, bundleId, boundaryId, traceId, clientContentSha256, archiveReceiptV2 };
}

// Shared Launcher archive date resolution so initial Drive upload and
// buffered backfill always select the exact same Vietnam daily folder.
export function resolveLauncherArchiveTimestamp(
  payload: Record<string, unknown> | undefined,
  generatedAt: string | undefined,
  receivedAt: string | undefined,
): Date {
  const receivedMs = receivedAt && Number.isFinite(Date.parse(receivedAt))
    ? Date.parse(receivedAt) : Date.now();
  const archiveDay = String(payload?.archive_date_vn || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(archiveDay)) {
    return new Date(`${archiveDay}T12:00:00+07:00`);
  }
  const unverified = payload?.event_time_unverified === true
    || payload?.time_unverified === true
    || payload?.clock_verified === false;
  if (unverified) {
    return new Date(`${vietnamDateKey(new Date(receivedMs))}T12:00:00+07:00`);
  }
  const launcherDay = String(payload?.date || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(launcherDay) && payload?.clock_verified === true) {
    const parsedMs = Date.parse(`${launcherDay}T12:00:00+07:00`);
    const year = Number(launcherDay.slice(0, 4));
    if (Number.isFinite(parsedMs) && year >= 2024 && year <= 2100
        && parsedMs <= receivedMs + 24 * 60 * 60_000
        && receivedMs - parsedMs <= 30 * 24 * 60 * 60_000) {
      return new Date(`${launcherDay}T12:00:00+07:00`);
    }
    return new Date(`${vietnamDateKey(new Date(receivedMs))}T12:00:00+07:00`);
  }
  if (generatedAt && Number.isFinite(Date.parse(generatedAt))) {
    const genMs = Date.parse(generatedAt);
    if (Math.abs(genMs - receivedMs) <= 36 * 60 * 60_000) return new Date(genMs);
  }
  return new Date(`${vietnamDateKey(new Date(receivedMs))}T12:00:00+07:00`);
}

export async function uploadRuntimeLog(
  env: RuntimeLogsEnv,
  actor: RuntimeLogActor,
  body: RuntimeLogBody,
): Promise<Record<string, unknown>> {
  const { source, severity, filename, generatedAt, receivedAt, content, bundleId, boundaryId, traceId, clientContentSha256, archiveReceiptV2 } = logEnvelope(actor, body);
  // The client hash attests its exact pre-sanitization payload; the archived envelope
  // has separate server raw/compressed hashes after redaction.
  if (archiveReceiptV2 && await sha256Hex(JSON.stringify(body.payload ?? null)) !== clientContentSha256) {
    throw new Error("RUNTIME_LOG_CONTENT_HASH_MISMATCH");
  }
  // D144 authority: persist the sanitized support log in InventoryCore first.
  // Google Drive is archive-only. A revoked user OAuth token must never make
  // Web Nhật ký unreadable or make Android support-log upload fail.
  const bufferedResponse = await core(env).fetch("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      filename,
      source,
      severity,
      generated_at: generatedAt,
      received_at: receivedAt,
      content,
      bundle_id: bundleId,
      client_content_sha256: clientContentSha256 || null,
    }),
  });
  const buffered = await bufferedResponse.json() as {
    error?: string;
    idempotent_replay?: boolean;
    file?: Record<string, unknown> | null;
  };
  if (!bufferedResponse.ok || !buffered.file) {
    throw new Error(`LOGS_BUFFER_FAILED:${buffered.error || bufferedResponse.status}`);
  }

  const localFile = buffered.file;
  const localId = String(localFile.log_id || "");
  if (archiveReceiptV2) {
    try {
      if (!env.R2_LOG_ARCHIVE) throw new Error("R2_LOG_ARCHIVE_NOT_CONFIGURED");
      const r2Archive = await archiveRuntimeLogToR2(env, localFile, source, actor.user_id, bundleId, clientContentSha256, content);
      if (r2Archive) return { receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true, archived: true, content_verified: true, bundle_id: bundleId, content_sha256: clientContentSha256, receipt_id: localId, stored_at: receivedAt };
      throw new Error("R2_LOG_ARCHIVE_NOT_CONFIGURED");
    } catch (error) {
      await markR2Retryable(env, localId, error);
      return { receipt_version: 2, status: "BUFFERED", durable: false, bundle_id: bundleId, content_sha256: clientContentSha256, receipt_id: localId, stored_at: receivedAt };
    }
  }
  if (buffered.idempotent_replay && localFile.drive_file_id && localFile.drive_synced_at) {
    return {
      status: "buffered_and_archived",
      source,
      severity,
      idempotent_replay: true,
      file: {
        id: localId,
        name: String(localFile.filename || filename),
        created_at: String(localFile.received_at || receivedAt),
        size: Number(localFile.size_bytes || content.length),
      },
      archive_status: "DRIVE_SYNCED",
    };
  }
  // E165: the Service is the durable owner of scheduled Web logs. Do not hold
  // the browser open while performing OAuth/Drive I/O; its local journal may be
  // acknowledged after InventoryCore has committed the immutable bundle.
  // Non-scheduled/manual support logs retain the direct Drive-confirmed path.
  if (source === "WEB" && String(body.reason || "").startsWith("scheduled_") &&
      env.LOGS_FOLDER_ID && FILE_ID_RE.test(env.LOGS_FOLDER_ID)) {
    return {
      status: "buffered", source, severity,
      file: { id: localId, name: filename, created_at: receivedAt,
              size: Number(localFile.size_bytes || content.length) },
      archive_status: "CORE_STAGED",
    };
  }
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) {
    await markDriveState(env, localId, "", "LOGS_FOLDER_NOT_CONFIGURED");
    return {
      status: "buffered",
      source,
      severity,
      file: {
        id: localId,
        name: filename,
        created_at: receivedAt,
        size: Number(localFile.size_bytes || content.length),
      },
      archive_status: "DEFERRED",
    };
  }

  try {
    const token = await refreshGoogleAccessToken(env);
    const effectiveFolder = actor.user_id === "launcher-system"
      ? ((await launcherFolderFromCore(env)) || env.LOGS_FOLDER_ID)
      : env.LOGS_FOLDER_ID;
    const archiveEnv = { ...env, LOGS_FOLDER_ID: effectiveFolder };
    await maybeCleanupRuntimeLogs(archiveEnv, token).catch(() => undefined);

    // PDA Launcher runs two device-local daily windows. Both initial upload
    // and deferred backfill resolve the daily folder through the same helper.
    const archiveTimestamp = actor.user_id === "launcher-system"
      ? resolveLauncherArchiveTimestamp(
          body.payload && typeof body.payload === "object" ? body.payload as Record<string, unknown> : undefined,
          generatedAt,
          receivedAt,
        )
      : new Date(generatedAt);
    const daily = await resolveRuntimeLogDailyFolder(archiveEnv, token, archiveTimestamp);
    const logicalBoundary = boundaryId
      ? await sha256Hex(`${source}|${actor.user_id}|${String((sanitize(body.device || {}) as Record<string, unknown>).device_id || "")}|${boundaryId}`)
      : "";
    const archiveId = `bundle:${bundleId}`;
    const existing = await findArchivedByIdentity(daily.id, token, archiveId);
    if (existing?.id) {
      await markDriveState(env, localId, String(existing.id));
      return {
        status: "buffered_and_archived",
        source,
        severity,
        file: {
          id: localId,
          name: filename,
          created_at: receivedAt,
          size: Number(localFile.size_bytes || content.length),
        },
        archive_status: "DRIVE_SYNCED",
        archive_date: daily.dateKey,
      };
    }

    const boundary = `supra_inventory_${crypto.randomUUID().replaceAll("-", "")}`;
    const metadata = JSON.stringify({
      name: filename,
      parents: [daily.id],
      mimeType: "application/json",
      appProperties: {
        project: "supra-inventory",
        source,
        severity,
        archive_id: archiveId,
        archive_date: daily.dateKey,
        bundle_id: bundleId || "legacy",
        boundary_id_hash: logicalBoundary || "none",
        trace_id: traceId ? safeSlug(traceId, "trace") : "none",
      },
    });
    const multipart = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      metadata,
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      content,
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const response = await fetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime,modifiedTime,size",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": `multipart/related; boundary=${boundary}`,
        },
        body: multipart,
      },
    );
    const payload = (await response.json()) as Record<string, unknown>;
    if (!response.ok || !payload.id) throw new Error(`LOGS_DRIVE_UPLOAD_FAILED:${response.status}`);
    await markDriveState(env, localId, String(payload.id));
    return {
      status: "buffered_and_archived",
      source,
      severity,
      file: {
        id: localId,
        name: filename,
        created_at: receivedAt,
        size: Number(localFile.size_bytes || content.length),
      },
      archive_status: "DRIVE_SYNCED",
      archive_date: daily.dateKey,
    };
  } catch (error) {
    await markDriveState(env, localId, "", archiveErrorCode(error));
    return {
      status: "buffered",
      source,
      severity,
      file: {
        id: localId,
        name: filename,
        created_at: receivedAt,
        size: Number(localFile.size_bytes || content.length),
      },
      archive_status: "DEFERRED",
    };
  }
}

type AgentRuntimeLogBody = {
  bundle_id?: unknown;
  source?: unknown;
  kind?: unknown;
  filename?: unknown;
  content?: unknown;
  content_sha256?: unknown;
  first_at_ms?: unknown;
  last_at_ms?: unknown;
  receipt_capabilities?: unknown;
};

const MAX_AGENT_LOG_CONTENT_CHARS = 3_500_000;

function scrubAgentLogContent(value: string): string {
  return value.slice(0, MAX_AGENT_LOG_CONTENT_CHARS)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/gi, "Bearer [REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_JWT]");
}

/** Agent log ingestion is intentionally separate from browser/PDA payload handling.
 * The Agent seals text locally, sends an actor-authenticated hash of that exact text,
 * and the Worker archives a redacted server envelope without the generic 192k truncation. */
export async function uploadAgentRuntimeLog(
  env: RuntimeLogsEnv,
  actor: RuntimeLogActor,
  rawBody: AgentRuntimeLogBody,
): Promise<Record<string, unknown>> {
  const bundleId = String(rawBody.bundle_id || "").trim().toLowerCase();
  const source = String(rawBody.source || "").trim().toUpperCase();
  const kind = String(rawBody.kind || "").trim().toLowerCase();
  const originalFilename = String(rawBody.filename || "").trim();
  const content = typeof rawBody.content === "string" ? rawBody.content : "";
  const contentSha256 = String(rawBody.content_sha256 || "").trim().toLowerCase();
  const firstAtMs = Number(rawBody.first_at_ms);
  const lastAtMs = Number(rawBody.last_at_ms);
  const supportsV2 = Array.isArray(rawBody.receipt_capabilities) && rawBody.receipt_capabilities.includes("archive_receipt_v2");
  if (source !== "AGENT" || !/^[a-f0-9]{32,64}$/.test(bundleId) || !/^(?:session|crash|scheduled|manual|error)$/.test(kind)
      || !originalFilename || originalFilename.length > 180 || !content || content.length > MAX_AGENT_LOG_CONTENT_CHARS
      || !/^[a-f0-9]{64}$/.test(contentSha256) || !Number.isSafeInteger(firstAtMs) || !Number.isSafeInteger(lastAtMs)
      || firstAtMs <= 0 || lastAtMs < firstAtMs || !supportsV2) {
    throw new Error("INVALID_AGENT_RUNTIME_LOG");
  }
  if (await sha256Hex(content) !== contentSha256) throw new Error("AGENT_RUNTIME_LOG_CONTENT_HASH_MISMATCH");
  const generatedAt = new Date(lastAtMs).toISOString();
  const receivedAt = new Date().toISOString();
  const filename = `agent_agent_${safeSlug(actor.user_id, "agent")}_${vietnamStamp(generatedAt)}_${bundleId.slice(0, 12)}.json`;
  const envelope = {
    format: "supra-inventory-agent-runtime-log-v3", schema_version: 3, bundle_id: bundleId,
    generated_at: generatedAt, received_at: receivedAt, source: "AGENT", severity: kind === "crash" || kind === "error" ? "ERROR" : "INFO",
    reason: `agent_${kind}`, actor: { user_id: scrubText(actor.user_id), employee_code: actor.employee_code ? scrubText(actor.employee_code) : null, display_name: scrubText(actor.display_name), role: scrubText(actor.role) },
    agent: { original_filename: safeSlug(originalFilename, "agent.log"), first_at_ms: firstAtMs, last_at_ms: lastAtMs, client_content_sha256: contentSha256 },
    payload: { text: scrubAgentLogContent(content) }, redaction: { sensitive_values: "REDACTED", max_file_chars: MAX_AGENT_LOG_CONTENT_CHARS },
  };
  const archiveContent = JSON.stringify(envelope, null, 2);
  const bufferedResponse = await core(env).fetch("https://inventory-core.internal/runtime-logs/upsert", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename, source: "AGENT", severity: envelope.severity, generated_at: generatedAt, received_at: receivedAt, content: archiveContent, bundle_id: bundleId, client_content_sha256: contentSha256 }),
  });
  const buffered = await bufferedResponse.json() as { error?: string; file?: Record<string, unknown> | null };
  if (!bufferedResponse.ok || !buffered.file) throw new Error(`AGENT_LOGS_BUFFER_FAILED:${buffered.error || bufferedResponse.status}`);
  const localId = String(buffered.file.log_id || "");
  try {
    if (!env.R2_LOG_ARCHIVE) throw new Error("R2_LOG_ARCHIVE_NOT_CONFIGURED");
    const archived = await archiveRuntimeLogToR2(env, buffered.file, "AGENT", actor.user_id, bundleId, contentSha256, archiveContent);
    if (!archived) throw new Error("R2_LOG_ARCHIVE_NOT_CONFIGURED");
    return { receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true, bundle_id: bundleId, content_sha256: contentSha256, receipt_id: localId, stored_at: receivedAt };
  } catch (error) {
    await markR2Retryable(env, localId, error);
    return { receipt_version: 2, status: "BUFFERED", durable: false, bundle_id: bundleId, content_sha256: contentSha256, error: error instanceof Error ? error.message : "R2_ARCHIVE_FAILED" };
  }
}


export type PendingRuntimeLogArchive = {
  log_id?: string;
  filename?: string;
  source?: string;
  severity?: string;
  content?: string;
};

async function archiveBufferedJson(
  env: RuntimeLogsEnv,
  token: string,
  item: PendingRuntimeLogArchive,
): Promise<string> {
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) throw new Error("LOGS_FOLDER_NOT_CONFIGURED");
  const logId = String(item.log_id || "");
  const filename = String(item.filename || "");
  const source = normalizeSource(item.source);
  const severity = normalizeSeverity(item.severity);
  const content = String(item.content || "");
  if (!/^local_[a-f0-9]{32}$/.test(logId) || !filename || !content) throw new Error("INVALID_BUFFERED_RUNTIME_LOG");

  // Retain the dedicated Launcher destination even when Drive archival was
  // deferred and the server retries hours or days after initial reception.
  const isLauncher = /^(?:scheduled|error|crash|manual)_android_launcher-/i.test(filename);
  if (isLauncher && !env.LAUNCHER_LOGS_FOLDER_ID) throw new Error("LAUNCHER_LOG_FOLDER_NOT_CONFIGURED");
  const destination = isLauncher
    ? { ...env, LOGS_FOLDER_ID: (await launcherFolderFromCore(env)) || env.LAUNCHER_LOGS_FOLDER_ID }
    : env;
  let sourceDate = new Date();
  try {
    const parsed = JSON.parse(content) as {
      generated_at?: string;
      received_at?: string;
      actor?: {user_id?: string};
      payload?: Record<string, unknown>;
    };
    if (parsed.actor?.user_id === "launcher-system" || isLauncher) {
      sourceDate = resolveLauncherArchiveTimestamp(parsed.payload, parsed.generated_at, parsed.received_at);
    } else if (parsed.generated_at && Number.isFinite(Date.parse(parsed.generated_at))) {
      sourceDate = new Date(parsed.generated_at);
    }
  } catch { /* Reconcile legacy malformed headers under current day. */ }
  const daily = await resolveRuntimeLogDailyFolder(destination, token, sourceDate);
  const identity = await archiveIdentityFromEnvelope(content, logId);
  const archiveId = identity.archiveId;
  const existing = await findArchivedByIdentity(daily.id, token, archiveId);
  const existingId = String(existing?.id || "");
  if (existingId) return existingId;

  const boundary = `supra_runtime_retry_${crypto.randomUUID().replaceAll("-", "")}`;
  const metadata = JSON.stringify({
    name: filename,
    parents: [daily.id],
    mimeType: "application/json",
    appProperties: {
      project: "supra-inventory",
      source,
      severity,
      archive_id: archiveId,
      archive_date: daily.dateKey,
      bundle_id: identity.bundleId || "legacy",
      boundary_id_hash: identity.boundaryId ? await sha256Hex(identity.boundaryId) : "none",
    },
  });
  const multipart = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    metadata,
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    content,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const response = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime,modifiedTime,size",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/related; boundary=${boundary}`,
      },
      body: multipart,
    },
  );
  const payload = (await response.json()) as { id?: string };
  if (!response.ok || !payload.id) throw new Error(`LOGS_DRIVE_RETRY_UPLOAD_FAILED:${response.status}`);
  return payload.id;
}

export async function retryBufferedRuntimeLogArchives(
  env: RuntimeLogsEnv,
  limit = 20,
  prefetched?: { items: PendingRuntimeLogArchive[] },
): Promise<{ pending: number; synced: number; failed: number }> {
  if (!env.INVENTORY_CORE || !env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) {
    return { pending: 0, synced: 0, failed: 0 };
  }
  let items: PendingRuntimeLogArchive[];
  if (prefetched) {
    items = prefetched.items;
  } else {
    const pendingResponse = await core(env).fetch(
      `https://inventory-core.internal/runtime-logs/pending-drive?limit=${Math.max(1, Math.min(50, Math.trunc(limit || 20)))}`,
    );
    const pendingPayload = await pendingResponse.json() as { items?: PendingRuntimeLogArchive[] };
    if (!pendingResponse.ok) throw new Error(`LOGS_PENDING_READ_FAILED:${pendingResponse.status}`);
    items = Array.isArray(pendingPayload.items) ? pendingPayload.items : [];
  }
  if (!items.length) return { pending: 0, synced: 0, failed: 0 };

  let token: string;
  try {
    token = await refreshGoogleAccessToken(env);
  } catch (error) {
    const code = archiveErrorCode(error);
    await Promise.all(items.map((item) => markDriveState(env, String(item.log_id || ""), "", code)));
    return { pending: items.length, synced: 0, failed: items.length };
  }

  await maybeCleanupRuntimeLogs(env, token).catch(() => undefined);
  let synced = 0;
  let failed = 0;
  for (const item of items) {
    const logId = String(item.log_id || "");
    try {
      const driveId = await archiveBufferedJson(env, token, item);
      await markDriveState(env, logId, driveId);
      synced += 1;
    } catch (error) {
      await markDriveState(env, logId, "", archiveErrorCode(error));
      failed += 1;
    }
  }
  return { pending: items.length, synced, failed };
}

export async function uploadAgentRuntimeLogText(
  env: RuntimeLogsEnv,
  filenameValue: string,
  contentValue: string,
): Promise<Record<string, unknown>> {
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) throw new Error("LOGS_FOLDER_NOT_CONFIGURED");
  const filename = String(filenameValue || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, 140);
  if (!filename || !/^(?:agent_|scheduled_agent_|error_agent_|crash_agent_)[A-Za-z0-9._-]+_[0-9]{8}_[0-9]{6}\.log$/.test(filename)) {
    throw new Error("INVALID_AGENT_LOG_FILENAME");
  }

  let content = String(contentValue || "");
  if (content.length > 8_000_000) content = content.slice(content.length - 8_000_000);
  content = content
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/gi, "Bearer [REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_JWT]");

  const token = await refreshGoogleAccessToken(env);
  await maybeCleanupRuntimeLogs(env, token).catch(() => undefined);
  const daily = await resolveRuntimeLogDailyFolder(env, token);
  const archiveId = `agent:${await sha256Hex(filename + "\n" + content)}`;
  const existing = await findArchivedByIdentity(daily.id, token, archiveId)
    || await findArchivedByFilename(daily.id, token, filename);
  if (existing) return { status: "already_uploaded", archive_status: "DRIVE_SYNCED", file: existing, archive_date: daily.dateKey };

  const boundary = `supra_agent_log_${crypto.randomUUID().replaceAll("-", "")}`;
  const metadata = JSON.stringify({
    name: filename,
    parents: [daily.id],
    mimeType: "text/plain",
    appProperties: {
      project: "supra-inventory",
      source: "AGENT",
      severity: /^(?:crash_|error_)/.test(filename) ? "ERROR" : "INFO",
      archive_id: archiveId,
      archive_date: daily.dateKey,
    },
  });
  const multipart = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    metadata,
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    content,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const response = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,createdTime,modifiedTime,size",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/related; boundary=${boundary}`,
      },
      body: multipart,
    },
  );
  const payload = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`AGENT_LOGS_DRIVE_UPLOAD_FAILED:${response.status}`);
  return { status: "uploaded", archive_status: "DRIVE_SYNCED", file: payload, archive_date: daily.dateKey };
}

export async function listRuntimeLogs(
  env: RuntimeLogsEnv,
  sourceValue: string,
  limitValue: number,
  daysValue = 30,
  pageTokenValue = "",
  fromValue = "",
  toValue = "",
): Promise<Record<string, unknown>> {
  // The existing /api/admin/logs route already requires ADMIN/ROOT. An
  // explicit source=DIAGNOSTICS triggers a one-shot inspection; ordinary
  // Web/Android list requests never incur extra DO or Google API calls.
  if (String(sourceValue || "").trim().toUpperCase() === "DIAGNOSTICS") {
    const [bufferResponse, drive] = await Promise.all([
      core(env).fetch("https://inventory-core.internal/runtime-logs/archive-diagnostics"),
      probeRuntimeLogArchiveDestination(env),
    ]);
    if (!bufferResponse.ok) throw new Error(`LOG_ARCHIVE_DIAGNOSTICS_CORE_HTTP_${bufferResponse.status}`);
    const buffer = await bufferResponse.json() as Record<string, unknown>;
    return { status: "OK", checked_at: new Date().toISOString(), buffer, drive };
  }
  const source = normalizeSource(sourceValue);
  const limit = Math.max(1, Math.min(500, Number(limitValue || 100)));
  const days = [30, 60, 90].includes(Number(daysValue)) ? Number(daysValue) : 30;
  const pageToken = String(pageTokenValue || "").trim();
  if (pageToken.length > 2048) throw new Error("INVALID_LOG_PAGE_TOKEN");

  const params = new URLSearchParams({
    source,
    limit: String(limit),
    days: String(days),
  });
  if (fromValue && toValue) { params.set("from", fromValue); params.set("to", toValue); }
  if (pageToken) params.set("page_token", pageToken);
  const response = await core(env).fetch(
    `https://inventory-core.internal/runtime-logs/list?${params.toString()}`,
  );
  const payload = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(`LOGS_BUFFER_LIST_FAILED:${String(payload.error || response.status)}`);
  return payload;
}

export async function readRuntimeLog(env: RuntimeLogsEnv, fileId: string): Promise<Record<string, unknown>> {
  const id = String(fileId || "").trim();
  if (/^local_[a-f0-9]{32}$/.test(id)) {
    const response = await core(env).fetch(
      `https://inventory-core.internal/runtime-logs/file?log_id=${encodeURIComponent(id)}`,
    );
    const payload = await response.json() as Record<string, unknown>;
    if (!response.ok) throw new Error(`LOGS_BUFFER_READ_FAILED:${String(payload.error || response.status)}`);
    const r2 = payload.r2 && typeof payload.r2 === "object" ? payload.r2 as Record<string, unknown> : null;
    const objectKey = String(r2?.object_key || "");
    const expectedSha256 = String(r2?.sha256 || "");
    if (env.R2_LOG_ARCHIVE && /^v2\/[A-Z]+\/[a-f0-9]{32,64}\.json\.gz$/.test(objectKey) && /^[a-f0-9]{64}$/.test(expectedSha256)) {
      const object = await env.R2_LOG_ARCHIVE.get(objectKey);
      if (!object) throw new Error("R2_ARCHIVE_READBACK_MISSING");
      const raw = await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
      if (await sha256Hex(raw) !== expectedSha256) throw new Error("R2_ARCHIVE_READBACK_HASH_MISMATCH");
      let content: unknown; try { content = JSON.parse(raw); } catch { content = { raw: scrubText(raw) }; }
      return { file: payload.file, content: sanitize(content), archive_status: "ARCHIVE_SYNCED", r2: { sha256: expectedSha256, stored_at: r2?.stored_at } };
    }
    return payload;
  }

  // Compatibility read for Drive-backed IDs that may be opened from an older
  // browser state. New D144 list pages use InventoryCore local IDs.
  if (!env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID)) throw new Error("LOGS_FOLDER_NOT_CONFIGURED");
  if (!FILE_ID_RE.test(id)) throw new Error("INVALID_LOG_FILE_ID");
  const token = await refreshGoogleAccessToken(env);
  const metadataResponse = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,parents,mimeType,size,createdTime`,
    { headers: { authorization: `Bearer ${token}`, accept: "application/json" } },
  );
  const metadata = (await metadataResponse.json()) as { id?: string; name?: string; parents?: string[]; mimeType?: string; size?: string; createdTime?: string };
  if (!metadataResponse.ok) throw new Error(`LOGS_DRIVE_METADATA_FAILED:${metadataResponse.status}`);
  if (!metadata.parents?.includes(env.LOGS_FOLDER_ID) || metadata.mimeType !== "application/json") throw new Error("LOG_FILE_OUTSIDE_SCOPE");

  const contentResponse = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`,
    { headers: { authorization: `Bearer ${token}`, accept: "application/json" } },
  );
  if (!contentResponse.ok) throw new Error(`LOGS_DRIVE_READ_FAILED:${contentResponse.status}`);
  const text = (await contentResponse.text()).slice(0, 210_000);
  let content: unknown;
  try { content = JSON.parse(text); } catch { content = { raw: scrubText(text) }; }
  return {
    file: {
      id: metadata.id,
      name: metadata.name,
      created_at: metadata.createdTime,
      size: Number(metadata.size || 0),
    },
    content: sanitize(content),
  };
}



// D173-E170: fixed-scope daily Drive evidence for the existing Agent Apps Script
// transport. Metadata and bounded allowlisted error-code counts ONLY. Never
// return file IDs, names, body, user identifiers, OAuth information or raw errors.
// The caller is the existing short-lived owner-HMAC Worker diagnostic endpoint.
export async function collectD173AgentDriveEvidence(
  env: RuntimeLogsEnv, dayVn: string, startUtc: string, endUtc: string,
): Promise<Record<string, unknown>> {
  const unavailable = (reason: string) => ({
    status: reason, source: "AGENT_DRIVE_SCOPED_READ",
    files_observed: null, files_parsed: 0, files_skipped: 0,
    by_hour: [], diagnostics: {}, fleet_coverage: "UNVERIFIED",
  });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayVn) ||
      !env.LOGS_FOLDER_ID || !FILE_ID_RE.test(env.LOGS_FOLDER_ID))
    return unavailable("INVALID_SCOPE_OR_LOG_ROOT");
  const startMs = Date.parse(startUtc), endMs = Date.parse(endUtc);
  if (!Number.isFinite(startMs) || endMs - startMs !== 86_400_000 ||
      startMs < Date.now() - 35 * 86_400_000 || endMs > Date.now() + 60_000)
    return unavailable("INVALID_WINDOW");
  let token: string;
  try { token = await refreshGoogleAccessToken(env); }
  catch { return unavailable("OAUTH_NOT_AVAILABLE"); }
  type Entry = { id?: string; name?: string; mimeType?: string; size?: string; createdTime?: string };
  const observed: Array<{ id: string; size: number; hour: string; kind: string }> = [];
  let truncated = false;
  let invisibleFolders = 0;
  let availableFolders = 0;
  let readError = false;
  const day0 = new Date(dayVn + "T12:00:00Z");
  for (const offset of [0, 1, 2]) {
    const d = new Date(day0.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    // The second/third folder may not have been created at the 05:30 cutoff.
    const params = new URLSearchParams({
      q: "'" + driveQueryEscape(env.LOGS_FOLDER_ID) + "' in parents and trashed = false" +
        " and mimeType = 'application/vnd.google-apps.folder' and name = '" + d + "'",
      spaces: "drive", fields: "files(id,mimeType),nextPageToken", pageSize: "5",
    });
    let folderId = "";
    try {
      const resp = await fetch("https://www.googleapis.com/drive/v3/files?" + params, {
        headers: {authorization: "Bearer " + token, accept: "application/json"},
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) { readError = true; break; }
      const data = await resp.json() as { files?: Entry[] };
      const folder = (data.files || []).find(x => x.mimeType === "application/vnd.google-apps.folder");
      if (!folder?.id || !FILE_ID_RE.test(folder.id)) { invisibleFolders++; continue; }
      folderId = folder.id;
      availableFolders++;
    } catch { readError = true; break; }
    let next = "";
    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({
        q: "'" + driveQueryEscape(folderId) + "' in parents and trashed = false",
        spaces: "drive", fields: "nextPageToken,files(id,name,mimeType,size,createdTime)",
        pageSize: "100",
      });
      if (next) q.set("pageToken", next);
      try {
        const resp = await fetch("https://www.googleapis.com/drive/v3/files?" + q, {
          headers: {authorization: "Bearer " + token, accept: "application/json"},
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) { readError = true; break; }
        const data = await resp.json() as { files?: Entry[]; nextPageToken?: string };
        for (const file of data.files || []) {
          const name = String(file.name || "");
          const match = /^(checkpoint|session|manual|error)_agent_[A-Za-z0-9._-]{1,60}_(\d{8})_(\d{6})_[a-f0-9]{8,24}\.log$/i.exec(name);
          if (!match || !FILE_ID_RE.test(String(file.id || "")) ||
              file.mimeType !== "text/plain") continue;
          const localDate = match[2];
          const localTime = match[3];
          const generated = Date.parse(
            localDate.slice(0, 4) + "-" + localDate.slice(4, 6) + "-" + localDate.slice(6, 8) +
            "T" + localTime.slice(0, 2) + ":" + localTime.slice(2, 4) + ":" +
            localTime.slice(4, 6) + "+07:00");
          if (!Number.isFinite(generated) || generated < startMs || generated >= endMs) continue;
          observed.push({id:String(file.id), size:Number(file.size || 0),
            hour:new Date(generated).toISOString().slice(0,13)+":00:00Z",
            kind:match[1].toUpperCase()});
        }
        next = String(data.nextPageToken || "");
        if (!next) break;
        if (page === 4) truncated = true;
      } catch { readError = true; break; }
    }
    if (readError) break;
  }
  // Suffix hashes, file names and IDs never leave this function.
  const byHour = new Map<string, {hour_utc:string; observed:number; checkpoint:number; session:number; manual:number; error:number}>();
  for (const item of observed) {
    const row = byHour.get(item.hour) || {hour_utc:item.hour,observed:0,checkpoint:0,session:0,manual:0,error:0};
    row.observed++;
    if (item.kind === "CHECKPOINT") row.checkpoint++;
    else if (item.kind === "SESSION") row.session++;
    else if (item.kind === "MANUAL") row.manual++;
    else if (item.kind === "ERROR") row.error++;
    byHour.set(item.hour,row);
  }
  // File content is only read for a bounded, explicitly sampled subset.
  // No entire log body or identifiers are returned to GitHub Actions.
  const MAX_FILES = 24, MAX_BYTES = 240_000;
  const candidates = observed.filter(x => x.size > 0 && x.size <= MAX_BYTES)
    .sort((a,b) => (a.kind === "ERROR" ? -1 : 0) - (b.kind === "ERROR" ? -1 : 0))
    .slice(0,MAX_FILES);
  let parsed=0, failed=0;
  const codes: Record<string,number> = {};
  const safePatterns: Array<[string,RegExp]> = [
    ["FIRESTORE_LISTEN_DENIED", /D173_E169 FIRESTORE_LISTEN_FAILURE[^\r\n]*grpc=PermissionDenied/g],
    ["FIRESTORE_LISTEN_OTHER", /D173_E169 FIRESTORE_LISTEN_FAILURE[^\r\n]*grpc=(?!PermissionDenied)[A-Za-z]+/g],
    ["FIRESTORE_LISTEN_RECOVERED", /D173_E169 FIRESTORE_LISTEN_RECOVERED/g],
    ["FIRESTORE_LEGACY_DENIED", /PICKER_LOCK_LISTEN state=COOLDOWN grpc=PermissionDenied/g],
    ["RTDB_HEARTBEAT_SLOW", /D173_E169 RTDB_HEARTBEAT stage=ACK_SLOW/g],
    ["RTDB_HEARTBEAT_UNAVAILABLE", /RTDB HA liveness unavailable/g],
    ["RTDB_PROBE_UNAVAILABLE", /D173_E169 RTDB_PROBE stage=UNAVAILABLE/g],
    ["RTDB_SSE_UNAVAILABLE", /RTDB HA realtime observer unavailable/g],
    ["RTDB_SSE_RECOVERED", /RTDB HA realtime observer recovered/g],
    ["HA_LEASE_SLOW", /E141 HA_LEASE event=SLOW_ACK/g],
    ["HA_LEASE_FAILURE", /E141 HA_LEASE event=FAIL/g],
    ["HA_COORDINATOR_STALLED", /E141 HA_LEASE event=COORDINATOR_STALLED/g],
  ];
  for (let i=0; i<candidates.length; i+=4) {
    const tasks=candidates.slice(i,i+4).map(async item => {
      try {
        const resp = await fetch(
          "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(item.id) + "?alt=media",
          {headers:{authorization:"Bearer "+token,accept:"text/plain"},
            signal:AbortSignal.timeout(9000)});
        if (!resp.ok) { failed++; return; }
        const text = (await resp.text()).slice(0,MAX_BYTES);
        for (const [code,pattern] of safePatterns) {
          const count = [...text.matchAll(pattern)].length;
          if (count) codes[code] = (codes[code] || 0) + count;
        }
        parsed++;
      } catch { failed++; }
    });
    await Promise.all(tasks);
  }
  const skipped = observed.length - parsed;
  const partial = truncated || readError || invisibleFolders > 0 || skipped > 0;
  return {
    status:readError ? "READ_FAILED_PARTIAL" :
      observed.length === 0 ? "NO_FILES_VISIBLE_OR_NONE" :
      partial ? "PARTIAL" : "OBSERVED_SAMPLE_COMPLETE",
    source:"AGENT_DRIVE_SCOPED_READ", fleet_coverage:"UNVERIFIED",
    day_folders_visible:availableFolders, day_folders_unavailable:invisibleFolders,
    files_observed:observed.length, files_parsed:parsed,
    files_skipped:skipped, file_read_failures:failed,
    truncated, by_hour:[...byHour.values()].sort((a,b)=>a.hour_utc.localeCompare(b.hour_utc)),
    diagnostics:codes, classification:"ALLOWLIST_ONLY_NO_FILE_NAMES_OR_CONTENT",
  };
}
