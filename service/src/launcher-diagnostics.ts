import { uploadRuntimeLog } from "./runtime-logs";

interface LauncherDiagnosticEnv {
  APP_ENV: string;
  INVENTORY_CORE: DurableObjectNamespace;
  GOOGLE_DRIVE_OAUTH_CLIENT_ID?: string;
  GOOGLE_DRIVE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_OAUTH_REFRESH_TOKEN?: string;
  LOGS_FOLDER_ID?: string;
  LAUNCHER_LOGS_FOLDER_ID?: string;
}

const CORE_NAME = "inventory-core";
const DEVICE_KEY_RE = /^[a-f0-9]{64}$/;
const BOUNDARY_RE = /^launcher:[a-f0-9]{12,64}:\d{4}-\d{2}-\d{2}(?::[a-z0-9._-]{1,24})?$/;
const MAX_BODY_CHARS = 160_000;
const LAUNCHER_SENSITIVE_KEY = /authorization|bearer|token|password|passwd|otp|pin|passcode|totp|secret|private|credential|api.?key|refresh|cookie|signing|keystore|employee|full_name|display_name|contractor|mnv|imei|meid|serial|ssid|bssid|ip_address/i;
const lastUploadByDevice = new Map<string, number>();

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

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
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
    const deviceKey = String(url.searchParams.get("device_key") || "").trim().toLowerCase();
    const bundleId = String(url.searchParams.get("bundle_id") || "").trim().toLowerCase();
    const contentSha256 = String(url.searchParams.get("content_sha256") || "").trim().toLowerCase();
    if (!DEVICE_KEY_RE.test(deviceKey) || !/^[a-f0-9]{32,64}$/.test(bundleId)
        || (contentSha256 && !/^[a-f0-9]{64}$/.test(contentSha256))) {
      return json({ error: "INVALID_LAUNCHER_RECEIPT_QUERY" }, 400);
    }
    if (!(await isRegisteredDevice(env, deviceKey))) {
      return json({ error: "PDA_NOT_REGISTERED" }, 403);
    }
    const core = env.INVENTORY_CORE.get(env.INVENTORY_CORE.idFromName(CORE_NAME));
    const query = `device_key=${encodeURIComponent(deviceKey)}&bundle_id=${encodeURIComponent(bundleId)}`
      + (contentSha256 ? `&content_sha256=${encodeURIComponent(contentSha256)}` : "");
    const result = await core.fetch(
      `https://inventory-core.internal/runtime-logs/launcher-archive-status?${query}`,
    );
    const receipt = await result.json() as { status?: string; archived?: boolean; content_verified?: boolean; error?: string };
    if (result.status === 409) {
      return json({
        status: "CONFLICT",
        archived: false,
        content_verified: false,
        error: String(receipt.error || "LAUNCHER_LOG_CONTENT_MISMATCH"),
      }, 409);
    }
    return json({
      status: result.ok ? (receipt.archived === true ? "DRIVE_SYNCED" : "BUFFERED") : "NOT_FOUND",
      archived: result.ok && receipt.archived === true,
      content_verified: result.ok && receipt.content_verified === true,
    }, result.status === 404 ? 404 : result.ok ? 200 : 503);
  }
  if (request.method !== "POST" || url.pathname !== "/api/pda/launcher/logs") return null;

  if (env.APP_ENV !== "beta") return json({ error: "NOT_FOUND" }, 404);
  if (request.headers.get("x-supra-launcher-log-version") !== "1") {
    return json({ error: "LAUNCHER_LOG_HEADER_REQUIRED" }, 400);
  }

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
  const deviceKey = text(device.device_key, 64).toLowerCase();
  const packageName = text(device.package, 120);
  const boundaryId = text(input.boundary_id, 180);
  const generatedAt = text(input.generated_at, 80);
  const contentSha256 = text(input.content_sha256, 64).toLowerCase();

  if (!DEVICE_KEY_RE.test(deviceKey)
      || packageName !== "vn.supra.pdalauncher"
      || !BOUNDARY_RE.test(boundaryId)
      || (contentSha256 && !/^[a-f0-9]{64}$/.test(contentSha256))) {
    return json({ error: "INVALID_LAUNCHER_LOG_IDENTITY" }, 400);
  }

  if (!(await isRegisteredDevice(env, deviceKey))) {
    return json({ error: "PDA_NOT_REGISTERED" }, 403);
  }

  const now = Date.now();
  const previous = lastUploadByDevice.get(deviceKey) || 0;
  if (now - previous < 30_000) return json({ error: "LAUNCHER_LOG_RATE_LIMITED" }, 429);
  lastUploadByDevice.set(deviceKey, now);
  if (lastUploadByDevice.size > 512) {
    const cutoff = now - 12 * 60 * 60_000;
    for (const [key, seenAt] of lastUploadByDevice) {
      if (seenAt < cutoff) lastUploadByDevice.delete(key);
    }
  }

  const events = (Array.isArray(payload.events) ? payload.events.slice(0, 180) : []).map((ev) => sanitizeLauncherValue(ev));
  const summary = sanitizeLauncherValue(record(payload.summary)) as Record<string, unknown>;
  const { archiveDateVn, eventTimeUnverified } = resolveLauncherArchiveMeta(payload, now);

  try {
    // Use an independent root folder for Launcher; preserve Inventory logs root.
    if (!env.LAUNCHER_LOGS_FOLDER_ID) return json({ error: "LAUNCHER_LOG_FOLDER_NOT_CONFIGURED" }, 503);
    const result = await uploadRuntimeLog(
      { ...env, LOGS_FOLDER_ID: env.LAUNCHER_LOGS_FOLDER_ID },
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
        bundle_id: text(input.bundle_id, 64),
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
      },
    );
    // A 202 only acknowledges the Durable Object buffer, NOT Drive.
    // Launcher must retain its local JSONL until DRIVE_SYNCED is confirmed.
    const archived = result.archive_status === "DRIVE_SYNCED";
    return json({
      status: archived ? "DRIVE_SYNCED" : "BUFFERED",
      archived,
      archive_status: String(result.archive_status || "DEFERRED"),
    }, archived ? 200 : 202);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg === "LOGS_BUFFER_FAILED:RUNTIME_LOG_BUNDLE_ID_CONFLICT") {
      return json({ error: "LAUNCHER_LOG_BUNDLE_CONFLICT" }, 409);
    }
    if (msg === "LOGS_BUFFER_FAILED:INVALID_RUNTIME_LOG") {
      return json({ error: "LAUNCHER_LOG_INVALID_ENVELOPE" }, 400);
    }
    if (msg.startsWith("LOGS_BUFFER_FAILED:")) {
      return json({ error: "LAUNCHER_LOG_BUFFER_UNAVAILABLE" }, 503);
    }
    return json({ error: "LAUNCHER_LOG_UPLOAD_FAILED" }, 502);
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
