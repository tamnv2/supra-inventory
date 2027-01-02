import { uploadRuntimeLog } from "./runtime-logs";
import { createUploadLimiter, WORKER_DEVICE_LIMITER, type UploadLimiterTicket } from "./log-upload-limiter";

interface LauncherDiagnosticEnv {
  APP_ENV: string;
  INVENTORY_CORE: DurableObjectNamespace;
  GOOGLE_DRIVE_OAUTH_CLIENT_ID?: string;
  GOOGLE_DRIVE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN?: string;
  LOGS_FOLDER_ID?: string;
  LAUNCHER_LOGS_FOLDER_ID?: string;
  R2_LOG_ARCHIVE?: R2Bucket;
}

const CORE_NAME = "inventory-core";
const DEVICE_KEY_RE = /^[a-f0-9]{64}$/;
const BUNDLE_ID_RE = /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/;
const BOUNDARY_RE = /^launcher:[a-f0-9]{12,64}:\d{4}-\d{2}-\d{2}(?::[a-z0-9._-]{1,24})?$/;
const MAX_LAUNCHER_EVENTS = 180;
const MAX_BODY_CHARS = 160_000;
const LAUNCHER_SENSITIVE_KEY = /authorization|bearer|token|password|passwd|otp|pin|passcode|totp|secret|private|credential|api.?key|refresh|cookie|signing|keystore|employee|full_name|display_name|contractor|mnv|imei|meid|serial|ssid|bssid|ip_address/i;
const launcherUploadLimiter = createUploadLimiter(30_000);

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

function scrubLauncherString(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, "[REDACTED_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[REDACTED_HEX]")
    .replace(/\b(otp|totp|pin|passcode|password|passwd|secret|token|credential|api[_-]?key|mnv|employee[_-]?code|full[_-]?name|display[_-]?name|contractor)\s*[:=]\s*[^\s,;"'}]+/gi, "$1=[REDACTED]")
    .replace(/(?:mật khẩu|mat khau|họ tên|ho ten|mã otp|ma otp)\s*[:=]?\s*[^\s,;"'}]+/gi, "[REDACTED]")
    .replace(/\b(?:MNV|NV|EMP)[A-Za-z0-9_-]{2,16}\b/g, "[REDACTED_MNV]")
    .replace(/\b(otp|code|pin)\s+\d{4,8}\b/gi, "$1 [REDACTED]")
    .slice(0, 2000);
}

function sanitizeLauncherValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return scrubLauncherString(value);
  if (depth >= 6) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.slice(0, 180).map((item) => sanitizeLauncherValue(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      if (LAUNCHER_SENSITIVE_KEY.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeLauncherValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function resolveLauncherArchiveMeta(payload: Record<string, unknown>, receivedAtMs: number): { archiveDateVn: string; eventTimeUnverified: boolean } {
  const serverVnDate = vietnamDateKey(new Date(receivedAtMs));
  const rawDate = text(payload.date, 20);
  // Require positive clock_verified proof from event/segment recording time;
  // legacy bundles missing clock_verified fall back to server VN receive date.
  const declaredVerified = payload.clock_verified === true
    && payload.event_time_unverified !== true
    && payload.time_unverified !== true;
  if (!declaredVerified || !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    return { archiveDateVn: serverVnDate, eventTimeUnverified: true };
  }
  const parsedMs = Date.parse(`${rawDate}T12:00:00+07:00`);
  const year = Number(rawDate.slice(0, 4));
  // Reject future-skewed dates (>1d ahead) or stale/out-of-range dates (>30d old).
  if (!Number.isFinite(parsedMs) || year < 2024 || year > 2100
      || parsedMs > receivedAtMs + 24 * 60 * 60_000
      || receivedAtMs - parsedMs > 30 * 24 * 60 * 60_000) {
    return { archiveDateVn: serverVnDate, eventTimeUnverified: true };
  }
  return { archiveDateVn: rawDate, eventTimeUnverified: false };
}

function json(payload: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(extraHeaders || {}),
    },
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function rawTrim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function text(value: unknown, max = 300): string {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, max);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function isRegisteredDevice(env: LauncherDiagnosticEnv, deviceKey: string): Promise<boolean> {
  const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName(CORE_NAME));
  const response = await core.fetch(
    `https://inventory-core.internal/pda-registry/status?device_key=${encodeURIComponent(deviceKey)}`,
  );
  if (!response.ok) return false;
  const payload = await response.json() as { registered?: boolean };
  return payload.registered === true;
}

async function processLauncherDiagnosticLog(
  request: Request,
  env: LauncherDiagnosticEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/api/pda/launcher/logs/status") {
    if (env.APP_ENV !== "beta") return json({ error: "NOT_FOUND" }, 404);
    // Header v2 asks for the strict archive_receipt_v2 proof. Missing or v1
    // headers keep the honest legacy v1 envelope so an installed v0.4.23
    // client can never delete its local bundle on a false receipt.
    const statusVersion = request.headers.get("x-supra-launcher-log-version") === "2" ? "2" : "1";
    const deviceKey = String(url.searchParams.get("device_key") || "").trim().toLowerCase();
    const bundleId = String(url.searchParams.get("bundle_id") || "").trim().toLowerCase();
    const contentSha256 = String(url.searchParams.get("content_sha256") || "").trim().toLowerCase();
    if (!DEVICE_KEY_RE.test(deviceKey) || !BUNDLE_ID_RE.test(bundleId)
        || (contentSha256 && !/^[a-f0-9]{64}$/.test(contentSha256))) {
      return json({ error: "INVALID_LAUNCHER_RECEIPT_QUERY" }, 400);
    }
    if (!(await isRegisteredDevice(env, deviceKey))) {
      return json({ error: "PDA_NOT_REGISTERED" }, 403);
    }
    const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName(CORE_NAME));
    const query = `device_key=${encodeURIComponent(deviceKey)}&bundle_id=${encodeURIComponent(bundleId)}`
      + (contentSha256 ? `&content_sha256=${encodeURIComponent(contentSha256)}` : "");
    let result: Response;
    try {
      result = await core.fetch(
        `https://inventory-core.internal/runtime-logs/launcher-archive-status?${query}`,
      );
    } catch {
      return json({
        status: "UNAVAILABLE",
        archived: false,
        content_verified: false,
        error: "LAUNCHER_LOG_STATUS_UNAVAILABLE",
        retryable: true,
      }, 503);
    }
    if (result.status === 404) {
      return json({
        status: "NOT_FOUND",
        archived: false,
        content_verified: false,
        client_hash_supplied: Boolean(contentSha256),
        stored_hash_present: false,
        content_hash_state: "NOT_FOUND",
        r2_evidence: "NOT_FOUND",
      }, 404);
    }
    let receipt: {
      status?: string;
      archived?: boolean;
      content_verified?: boolean;
      client_hash_supplied?: boolean;
      stored_hash_present?: boolean;
      content_hash_state?: string;
      receipt_version?: number;
      durable?: boolean;
      bundle_id?: string;
      content_sha256?: string;
      receipt_id?: string;
      stored_at?: string;
      r2_evidence?: string;
      error?: string;
    };
    try {
      receipt = await result.json() as typeof receipt;
    } catch {
      return json({
        status: "UNAVAILABLE",
        archived: false,
        content_verified: false,
        error: "LAUNCHER_LOG_STATUS_UNAVAILABLE",
        retryable: true,
      }, 503);
    }
    if (result.status === 409) {
      return json({
        status: "CONFLICT",
        archived: false,
        content_verified: false,
        client_hash_supplied: Boolean(contentSha256),
        stored_hash_present: receipt.stored_hash_present === true,
        content_hash_state: String(receipt.content_hash_state || "MISMATCH"),
        r2_evidence: String(receipt.r2_evidence || "PENDING"),
        error: String(receipt.error || "LAUNCHER_LOG_CONTENT_MISMATCH"),
      }, 409);
    }
    if (!result.ok) {
      return json({
        status: "UNAVAILABLE",
        archived: false,
        content_verified: false,
        error: String(receipt.error || "LAUNCHER_LOG_STATUS_UNAVAILABLE"),
        retryable: true,
      }, 503);
    }
    if (statusVersion === "1") {
      return json({
        status: "BUFFERED",
        archived: receipt.archived === true,
        // A v1 client hash is a file-hash declaration, not a server-verified
        // payload hash. Never claim verification and never invite deletion.
        content_verified: false,
        client_hash_supplied: Boolean(contentSha256),
        stored_hash_present: receipt.stored_hash_present === true,
        content_hash_state: "UNCHECKED_CLIENT_HASH",
        r2_evidence: String(receipt.r2_evidence || (receipt.archived === true ? "ARCHIVE_SYNCED" : "PENDING")),
      }, 200);
    }
    const r2Terminal = receipt.receipt_version === 2 && receipt.status === "ARCHIVE_SYNCED"
      && receipt.durable === true && receipt.archived === true && receipt.content_verified === true
      && receipt.bundle_id === bundleId && receipt.content_sha256 === contentSha256
      && typeof receipt.receipt_id === "string" && receipt.receipt_id.length > 0
      && typeof receipt.stored_at === "string" && Number.isFinite(Date.parse(receipt.stored_at));
    if (r2Terminal) return json({
      receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true, archived: true, content_verified: true,
      bundle_id: bundleId, content_sha256: contentSha256, receipt_id: receipt.receipt_id, stored_at: receipt.stored_at,
    }, 200);
    const archived = receipt.archived === true;
    return json({
      status: "BUFFERED",
      archived,
      content_verified: receipt.content_verified === true,
      client_hash_supplied: Boolean(contentSha256),
      stored_hash_present: receipt.stored_hash_present === true,
      content_hash_state: String(receipt.content_hash_state || "UNCHECKED_CLIENT_HASH"),
      r2_evidence: String(receipt.r2_evidence || (archived ? "ARCHIVE_SYNCED" : "PENDING")),
    }, 200);
  }
  if (request.method !== "POST" || url.pathname !== "/api/pda/launcher/logs") return null;

  if (env.APP_ENV !== "beta") return json({ error: "NOT_FOUND" }, 404);
  const logVersion = request.headers.get("x-supra-launcher-log-version");
  if (logVersion !== "1" && logVersion !== "2") {
    return json({ error: "LAUNCHER_LOG_HEADER_REQUIRED" }, 400);
  }
  const receiptV2 = logVersion === "2";

  const declaredLength = Number(request.headers.get("content-length") || "0");
  if (declaredLength > MAX_BODY_CHARS) return json({ error: "LAUNCHER_LOG_TOO_LARGE" }, 413);

  let raw = "";
  try {
    raw = await request.text();
  } catch {
    return json({ error: "INVALID_BODY" }, 400);
  }
  if (!raw || raw.length > MAX_BODY_CHARS) return json({ error: "LAUNCHER_LOG_TOO_LARGE" }, 413);

  let input: Record<string, unknown>;
  try {
    input = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return json({ error: "INVALID_JSON" }, 400);
  }

  if (input.schema !== "supra-launcher-log-v1") {
    return json({ error: "INVALID_LAUNCHER_LOG_SCHEMA" }, 400);
  }

  const device = record(input.device);
  const payload = record(input.payload);
  // Validate raw trimmed identity and digest lengths BEFORE any slicing so 65+ char inputs are rejected.
  const deviceKey = rawTrim(device.device_key).toLowerCase();
  const packageName = rawTrim(device.package);
  const boundaryId = rawTrim(input.boundary_id);
  const generatedAt = text(input.generated_at, 80);
  const rawBundlePresent = input.bundle_id !== undefined && input.bundle_id !== null && String(input.bundle_id).trim() !== "";
  const bundleId = rawTrim(input.bundle_id).toLowerCase();
  const rawContentShaPresent = input.content_sha256 !== undefined && input.content_sha256 !== null && String(input.content_sha256).trim() !== "";
  const contentSha256 = rawTrim(input.content_sha256).toLowerCase();

  if (!DEVICE_KEY_RE.test(deviceKey)
      || packageName !== "vn.supra.pdalauncher"
      || !BOUNDARY_RE.test(boundaryId)
      || !rawBundlePresent || !BUNDLE_ID_RE.test(bundleId)
      || !rawContentShaPresent || !/^[a-f0-9]{64}$/.test(contentSha256)) {
   return json({ error: "INVALID_LAUNCHER_LOG_IDENTITY" }, 400);
 }
  if (Array.isArray(payload.events) && payload.events.length > MAX_LAUNCHER_EVENTS) {
    return json({ error: "LAUNCHER_LOG_TOO_MANY_EVENTS", max_events: MAX_LAUNCHER_EVENTS }, 400);
  }
 const declaresReceiptV2 = Array.isArray(input.receipt_capabilities)
   && input.receipt_capabilities.includes("archive_receipt_v2");
 if (receiptV2) {
   // Strict v2: the capability and the payload hash must both match.
   if (!declaresReceiptV2) return json({ error: "LAUNCHER_LOG_RECEIPT_V2_CAPABILITY_REQUIRED" }, 400);
   if (await sha256Hex(JSON.stringify(input.payload ?? null)) !== contentSha256) {
     return json({ error: "LAUNCHER_LOG_CONTENT_HASH_MISMATCH" }, 400);
   }
 } else if (declaresReceiptV2) {
   // Contradictory version/capability is never silently downgraded.
   return json({ error: "LAUNCHER_LOG_VERSION_CAPABILITY_CONFLICT" }, 400);
 }

  if (!(await isRegisteredDevice(env, deviceKey))) {
    return json({ error: "PDA_NOT_REGISTERED" }, 403);
  }

  const now = Date.now();
  // Reserve while the upload runs; arm the window only once it really completed.
  // A failed attempt must not answer the honest retry with 429.
  const decision = launcherUploadLimiter.begin(deviceKey, now);
  if (!decision.allowed) {
    return json(
      {
        error: "LAUNCHER_LOG_RATE_LIMITED",
        source: WORKER_DEVICE_LIMITER,
        retry_after_seconds: decision.retryAfterSeconds,
      },
      429,
      { "retry-after": String(decision.retryAfterSeconds) },
    );
  }
  const uploadTicket = decision.ticket as UploadLimiterTicket;

  const events = (Array.isArray(payload.events) ? payload.events.slice(0, 180) : []).map((ev) => sanitizeLauncherValue(ev));
  const summary = sanitizeLauncherValue(record(payload.summary)) as Record<string, unknown>;
  const { archiveDateVn, eventTimeUnverified } = resolveLauncherArchiveMeta(payload, now);

  let uploaded = false;
  try {
   const result = await uploadRuntimeLog(
      env,
      {
        user_id: "launcher-system",
        employee_code: null,
        display_name: "SUPRA PDA Launcher",
        role: "LAUNCHER",
      },
      {
        source: "ANDROID",
        severity: text(input.severity, 16).toUpperCase() === "ERROR" ? "ERROR" : "INFO",
        reason: scrubLauncherString(text(input.reason, 120)) || "launcher_daily_diagnostic",
        generated_at: eventTimeUnverified ? new Date(now).toISOString() : generatedAt,
        bundle_id: bundleId,
        content_sha256: contentSha256,
        // Real v0.4.23 uploads describe content_sha256 over raw JSONL bytes;
        // only a v2 header may claim archive_receipt_v2.
        receipt_capabilities: receiptV2 ? ["archive_receipt_v2"] : [],
        boundary_id: boundaryId,
        trace_id: scrubLauncherString(text(input.trace_id, 180)),
        device: {
          device_id: "launcher-" + deviceKey.slice(0, 16),
          device_key: deviceKey,
          manufacturer: text(device.manufacturer, 80),
          brand: text(device.brand, 80),
          model: text(device.model, 100),
          device: text(device.device, 100),
          product: text(device.product, 100),
          hardware: text(device.hardware, 100),
          sdk_int: Number(device.sdk_int || 0),
          android_version: text(device.android_version, 40),
          package: packageName,
          version_name: text(device.version_name, 40),
          version_code: Number(device.version_code || 0),
        },
        payload: {
          schema: "supra-launcher-log-v1",
          date: text(payload.date, 20),
          archive_date_vn: archiveDateVn,
          event_time_unverified: eventTimeUnverified,
          upload_window: text(payload.upload_window, 80),
          ...(contentSha256 ? { content_sha256: contentSha256 } : {}),
          summary,
          events,
          privacy: {
            raw_passwords: "NEVER_COLLECTED",
            auth_tokens: "NEVER_COLLECTED",
            imei_meid_serial_raw: "NEVER_COLLECTED_IN_LOG_PAYLOAD",
            network_identifiers: "NO_SSID_BSSID_IP",
          },
        },
      }, receiptV2,
    );
    uploaded = true;
    if (!receiptV2) {
      return json({
        status: "BUFFERED",
        archived: false,
        durable: true,
        archive_status: String(result.archive_status || "CORE_STAGED"),
        bundle_id: bundleId,
        content_sha256: contentSha256,
        r2_evidence: "PENDING",
      }, 202);
    }
    const r2Terminal = result.receipt_version === 2
      && result.status === "ARCHIVE_SYNCED"
      && result.durable === true
      && result.archived === true
      && result.content_verified === true
      && result.bundle_id === bundleId
      && result.content_sha256 === contentSha256
      && typeof result.receipt_id === "string" && result.receipt_id.length > 0
      && typeof result.stored_at === "string" && Number.isFinite(Date.parse(result.stored_at));
    if (r2Terminal) {
      return json({
        receipt_version: 2, status: "ARCHIVE_SYNCED", durable: true,
        bundle_id: bundleId, content_sha256: contentSha256,
        receipt_id: result.receipt_id, stored_at: result.stored_at,
        archived: true, content_verified: true,
      }, 200);
    }
    return json({
      status: "BUFFERED",
      archived: false,
      durable: result.durable === true,
      content_verified: result.content_verified === true,
      archive_status: String(result.archive_status || "PENDING"),
      bundle_id: bundleId,
      content_sha256: contentSha256,
      r2_evidence: "PENDING",
    }, 202);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg === "LOGS_BUFFER_FAILED:RUNTIME_LOG_BUNDLE_ID_CONFLICT"
        || msg === "LOGS_BUFFER_FAILED:RUNTIME_LOG_BUNDLE_IDENTITY_CONFLICT") {
      return json({ error: "LAUNCHER_LOG_BUNDLE_CONFLICT" }, 409);
    }
    if (msg === "LOGS_BUFFER_FAILED:INVALID_RUNTIME_LOG") {
      return json({ error: "LAUNCHER_LOG_INVALID_ENVELOPE" }, 400);
    }
    if (msg.startsWith("LOGS_BUFFER_FAILED:")) {
      return json({ error: "LAUNCHER_LOG_BUFFER_UNAVAILABLE" }, 503);
    }
    return json({ error: "LAUNCHER_LOG_UPLOAD_FAILED" }, 502);
  } finally {
    if (uploaded) launcherUploadLimiter.complete(uploadTicket, Date.now());
    else launcherUploadLimiter.abort(uploadTicket);
  }
}


// D166 on-demand incident observability: one small SQLite counter increment
// per actual Launcher POST, including rejected requests. No device key,
// IP, payload, URL query or other identifying fields are persisted.
export async function handleLauncherDiagnosticLog(
  request: Request,
  env: LauncherDiagnosticEnv,
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (request.method !== "POST" || pathname !== "/api/pda/launcher/logs") {
    return processLauncherDiagnosticLog(request, env);
  }
  let result: Response;
  try {
    result = await processLauncherDiagnosticLog(request, env)
      || json({ error: "LAUNCHER_UPLOAD_ROUTE_MISSING" }, 404);
  } catch {
    result = json({ error: "LAUNCHER_UPLOAD_UNEXPECTED_FAILURE" }, 503);
  }
  try {
    const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName(CORE_NAME));
    await core.fetch("https://inventory-core.internal/runtime-logs/launcher-ingress-metric", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ http_status: result.status }),
    });
  } catch {
    // Telemetry must never change the actual Launcher upload response.
  }
  return result;
}
