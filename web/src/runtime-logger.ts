import { ApiError, getSessionDiagnosticIdentity, hasSession, uploadRuntimeLog } from "./api";
import { isLogQuietHour, nextLogWindowOpensAt } from "./log-quiet-hours";
import { WEB_VERSION } from "./web-version";

type Severity = "INFO" | "ERROR";
type SnapshotProvider = () => Record<string, unknown>;

function terminalArchiveReceipt(result: Record<string, unknown>, bundleId: string, contentSha256: string): boolean {
  if (Number(result.receipt_version) === 2) {
    const storedAt = typeof result.stored_at === "string" ? Date.parse(result.stored_at) : NaN;
    return result.status === "ARCHIVE_SYNCED" && result.durable === true && result.bundle_id === bundleId &&
      result.content_sha256 === contentSha256 && typeof result.receipt_id === "string" &&
      result.receipt_id.trim().length > 0 && Number.isFinite(storedAt);
  }
  return false;
}
type RuntimeEvent = {
  at: string;
  sequence?: number;
  level: Severity;
  category: string;
  name: string;
  duration_ms?: number;
  data?: unknown;
};

const DEVICE_KEY = "supra_inventory_web_device_id_v1";
const SLOT_PREFIX = "supra_inventory_web_log_slot_v3:";
const SLOT_RETRY_MS = 15 * 60_000;
const RATE_LIMIT_KEY_PREFIX = "supra_inventory_web_log_rate_limit_v1:";
const MAX_BACKOFF_MS = 6 * 60 * 60_000;
const MAX_SAFE_RETRY_AFTER_MS = 10 * 365 * 24 * 60 * 60_000;
const MAX_SLOT_ATTEMPTS = 4;
const PENDING_ERROR_KEY = "supra_inventory_web_pending_error_v1";
const SUPPORT_REQUEST_PREFIX = "supra_inventory_web_support_request_v2:";
const JOURNAL_PREFIX = "supra_inventory_web_runtime_journal_v2:";
const JOURNAL_INDEX_KEY = "supra_inventory_web_runtime_journal_index_v2";
const MAX_JOURNAL_CHARS = 720_000;
const MAX_JOURNAL_EVENTS = 320;
const MAX_EVENTS = 420;
const MAX_D171_USAGE_BUCKETS = 180;
// D171: process-local usage attribution; a counted event never triggers storage or provider I/O.
type D171UsageBucket = { hour_utc: string; family: string; events: number; errors: number; duration_samples: number; duration_sum_ms: number; duration_max_ms: number; http_attempts: number; websocket_frames_sent: number };
const d171UsageBuckets = new Map<string, D171UsageBucket>();
let d171UsageOverflow = 0;
// Fixed families only: never persist raw path, query, user or SKU in usage counters.
function safeD173ApiFamily(route: string): string {
  if (route.startsWith("/api/reporter/snapshot")) return "REPORTER_SNAPSHOT";
  if (route.startsWith("/api/picker/snapshot")) return "PICKER_SNAPSHOT";
  if (route.startsWith("/api/reporter/queue")) return "REPORTER_QUEUE";
  if (route.startsWith("/api/reporter/overdue")) return "REPORTER_OVERDUE";
  if (route.startsWith("/api/reporter/counters")) return "REPORTER_COUNTERS";
  if (route.startsWith("/api/reporter/recent")) return "REPORTER_RECENT";
  if (route.startsWith("/api/reporter/batch-tickets")) return "REPORTER_DETAILS";
  if (route.startsWith("/api/picker/reports")) return "PICKER_REPORTS";
  if (route.startsWith("/api/picker/results")) return "PICKER_ACK";
  if (route.startsWith("/api/realtime/ticket")) return "REALTIME_TICKET";
  if (route.startsWith("/api/realtime/delta")) return "REALTIME_DELTA";
  if (route.startsWith("/api/skus/")) return "CATALOG";
  if (route.startsWith("/api/auth/")) return "AUTH";
  if (route.startsWith("/api/admin/")) return "ADMIN";
  if (route.startsWith("/api/logs/")) return "LOG_ARCHIVE";
  return "OTHER";
}
function recordD171UsageEvent(event: RuntimeEvent): void {
  if (!["API", "REALTIME", "NETWORK", "PERF", "SESSION", "UI", "PAGE"].includes(event.category)) return;
  let family = /^[A-Za-z0-9_.-]{1,48}$/.test(event.name) ? event.name : "OTHER";
  let httpAttempts = 0;
  let websocketFramesSent = 0;
  // Reuse the already-sanitized API wrapper event, without adding fetch/polling.
  if (event.category === "API" && event.data && typeof event.data === "object") {
    const data = event.data as Record<string, unknown>;
    const route = typeof data.route === "string" ? data.route : "";
    const method = ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(data.method))
      ? String(data.method) : "OTHER";
    const transport = ["HTTP", "WEBSOCKET", "WS_HTTP_HEDGE"].includes(String(data.transport)) ? String(data.transport) : "HTTP";
    httpAttempts = Math.max(0, Math.min(4, Number(data.http_attempts ?? (transport === "HTTP" ? 1 : 0)) || 0));
    websocketFramesSent = Math.max(0, Math.min(2, Number(data.websocket_frames_sent || 0) || 0));
    family = transport + "." + method + "." + safeD173ApiFamily(route);
  }
  const hour = event.at.slice(0, 13) + ":00:00Z";
  const key = hour + "|" + event.category + "|" + family;
  let bucket = d171UsageBuckets.get(key);
  if (!bucket) {
    if (d171UsageBuckets.size >= MAX_D171_USAGE_BUCKETS) {
      const oldest = d171UsageBuckets.keys().next().value;
      if (oldest !== undefined) d171UsageBuckets.delete(oldest);
      d171UsageOverflow++;
    }
    bucket = { hour_utc: hour, family: event.category + ":" + family, events: 0, errors: 0, duration_samples: 0, duration_sum_ms: 0, duration_max_ms: 0, http_attempts: 0, websocket_frames_sent: 0 };
    d171UsageBuckets.set(key, bucket);
  }
  bucket.events++;
  bucket.http_attempts += httpAttempts;
  bucket.websocket_frames_sent += websocketFramesSent;
  if (event.level === "ERROR") bucket.errors++;
  if (typeof event.duration_ms === "number" && Number.isFinite(event.duration_ms)) {
    const elapsed = Math.max(0, Math.min(120000, event.duration_ms));
    bucket.duration_samples++;
    bucket.duration_sum_ms += elapsed;
    bucket.duration_max_ms = Math.max(bucket.duration_max_ms, elapsed);
  }
}

const MAX_LONG_TASKS = 100;
const events: RuntimeEvent[] = [];
const longTasks: Array<{ at: string; start_ms: number; duration_ms: number; name: string }> = [];
const startedAt = Date.now();
let snapshotProvider: SnapshotProvider = () => ({});
let initialized = false;
let scheduledSendInFlight = false;
let journalPersistTimer: number | null = null;
let journalKey = "";
const supportRequestsInFlight = new Set<string>();
let journalState: {
  format: "supra-web-runtime-journal-v2";
  session_key: string;
  next_sequence: number;
  dropped_events: number;
  last_updated_at: string;
  events: RuntimeEvent[];
} | null = null;

function redactText(value: string): string {
  let next = value.slice(0, 2_000);
  next = next.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]");
  next = next.replace(/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/gi, "Bearer [REDACTED]");
  next = next.replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_JWT]");
  next = next.replace(/(authorization|token|password|secret|private[_ -]?key|api[_ -]?key|refresh[_ -]?token|cookie|keystore|signing)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]");
  return next;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 7) return "[TRUNCATED]";
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 220).map((item) => sanitize(item, depth + 1));
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 120)) {
      output[key] = /authorization|bearer|token|password|secret|private|credential|api.?key|refresh|cookie|signing|keystore/i.test(key)
        ? "[REDACTED]"
        : sanitize(item, depth + 1);
    }
    return output;
  }
  return redactText(String(value));
}


function journalSessionKey(): string {
  const identity = getSessionDiagnosticIdentity();
  if (!identity || identity.session_channel !== "WEB") return "";
  return `${identity.user_id}:${identity.session_generation}`;
}

function journalStorageKey(sessionKey: string): string {
  return JOURNAL_PREFIX + sessionKey;
}

function pruneOldJournals(currentStorageKey: string): void {
  try {
    const raw = localStorage.getItem(JOURNAL_INDEX_KEY);
    const parsed = raw ? JSON.parse(raw) as Array<{ key?: string; updated_at?: string }> : [];
    const next = parsed
      .filter((item) => item && typeof item.key === "string" && item.key.startsWith(JOURNAL_PREFIX))
      .filter((item) => item.key !== currentStorageKey);
    next.unshift({ key: currentStorageKey, updated_at: new Date().toISOString() });
    const keep = next.slice(0, 3);
    const keepSet = new Set(keep.map((item) => item.key));
    for (const item of next.slice(3)) {
      if (item.key && !keepSet.has(item.key)) localStorage.removeItem(item.key);
    }
    localStorage.setItem(JOURNAL_INDEX_KEY, JSON.stringify(keep));
  } catch {
    // Diagnostics persistence is best-effort and must never block business UI.
  }
}

function ensureJournal(): typeof journalState {
  const sessionKey = journalSessionKey();
  if (!sessionKey) {
    journalKey = "";
    journalState = null;
    return null;
  }
  const storageKey = journalStorageKey(sessionKey);
  if (journalState && journalKey === storageKey) return journalState;
  journalKey = storageKey;
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) as typeof journalState : null;
    if (
      parsed &&
      parsed.format === "supra-web-runtime-journal-v2" &&
      parsed.session_key === sessionKey &&
      Array.isArray(parsed.events)
    ) {
      journalState = {
        format: "supra-web-runtime-journal-v2",
        session_key: sessionKey,
        next_sequence: Math.max(1, Math.trunc(Number(parsed.next_sequence || 1))),
        dropped_events: Math.max(0, Math.trunc(Number(parsed.dropped_events || 0))),
        last_updated_at: String(parsed.last_updated_at || new Date().toISOString()),
        events: parsed.events.slice(-MAX_JOURNAL_EVENTS),
      };
    } else {
      journalState = null;
    }
  } catch {
    journalState = null;
  }
  if (!journalState) {
    journalState = {
      format: "supra-web-runtime-journal-v2",
      session_key: sessionKey,
      next_sequence: 1,
      dropped_events: 0,
      last_updated_at: new Date().toISOString(),
      events: [],
    };
  }
  pruneOldJournals(storageKey);
  return journalState;
}

function persistJournalNow(): void {
  journalPersistTimer = null;
  const existingJournal = journalState;
  const existingKey = journalKey;
  const journal = existingJournal && existingKey ? existingJournal : ensureJournal();
  const storageKey = existingJournal && existingKey ? existingKey : journalKey;
  if (!journal || !storageKey) return;
  try {
    journal.last_updated_at = new Date().toISOString();
    while (journal.events.length > MAX_JOURNAL_EVENTS) {
      journal.events.shift();
      journal.dropped_events += 1;
    }
    let encoded = JSON.stringify(journal);
    while (encoded.length > MAX_JOURNAL_CHARS && journal.events.length > 20) {
      journal.events.splice(0, Math.min(20, journal.events.length));
      journal.dropped_events += 20;
      encoded = JSON.stringify(journal);
    }
    localStorage.setItem(storageKey, encoded);
  } catch {
    // Storage quota/private-mode failures are diagnostics-only.
  }
}

function scheduleJournalPersist(): void {
  if (journalPersistTimer != null) return;
  journalPersistTimer = window.setTimeout(persistJournalNow, 250);
}

function journalSnapshot(): Record<string, unknown> {
  const journal = ensureJournal();
  if (!journal) return { persistent: false };
  const first = journal.events[0]?.sequence ?? null;
  const last = journal.events[journal.events.length - 1]?.sequence ?? null;
  return {
    persistent: true,
    format: journal.format,
    session_key: journal.session_key,
    first_sequence: first,
    last_sequence: last,
    dropped_events: journal.dropped_events,
    recent_events: journal.events.slice(-260),
  };
}

function markJournalDriveSynced(lastSequence: number | null): void {
  const journal = ensureJournal();
  if (!journal || lastSequence == null) return;
  journal.events = journal.events.filter((event) => Number(event.sequence || 0) > lastSequence);
  journal.dropped_events = 0;
  scheduleJournalPersist();
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function pushEvent(event: RuntimeEvent): void {
  const normalized: RuntimeEvent = {
    ...event,
    at: event.at || new Date().toISOString(),
    level: event.level === "ERROR" ? "ERROR" : "INFO",
    category: redactText(event.category || "APP"),
    name: redactText(event.name || "event"),
    duration_ms: event.duration_ms == null ? undefined : Math.max(0, Math.round(event.duration_ms * 100) / 100),
    data: sanitize(event.data),
  };
  recordD171UsageEvent(normalized);
  const journal = ensureJournal();
  if (journal) {
    normalized.sequence = journal.next_sequence++;
    journal.events.push(normalized);
    if (journal.events.length > MAX_JOURNAL_EVENTS) {
      journal.events.shift();
      journal.dropped_events += 1;
    }
    scheduleJournalPersist();
  }
  while (events.length >= MAX_EVENTS) events.shift();
  events.push(normalized);
}

export function runtimeLogEvent(message: string, level = "INFO", data?: unknown): void {
  pushEvent({
    at: new Date().toISOString(),
    level: String(level).toUpperCase() === "ERROR" ? "ERROR" : "INFO",
    category: "APP",
    name: message,
    data,
  });
}

export function runtimeLogMetric(
  category: string,
  name: string,
  data?: unknown,
  durationMs?: number,
  level: Severity = "INFO",
): void {
  pushEvent({
    at: new Date().toISOString(),
    level,
    category,
    name,
    duration_ms: durationMs,
    data,
  });
}

function deviceId(): string {
  const existing = localStorage.getItem(DEVICE_KEY);
  if (existing) return existing;
  const created = `web-${crypto.randomUUID()}`;
  localStorage.setItem(DEVICE_KEY, created);
  return created;
}

function vietnamParts(date = new Date()): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

function currentSlotKey(): string | null {
  const parts = vietnamParts();
  const minuteOfDay = (Number(parts.hour || 0) % 24) * 60 + Number(parts.minute || 0);
  // E165/E167: Owner-approved 00:00, 06:00..22:00 (2h) VN slots.
  // Do not alter this cadence merely to match the separate 05:00 report cut.
  const candidates = [0, 360, 480, 600, 720, 840, 960, 1080, 1200, 1320];
  const minute = [...candidates].reverse().find((value) => minuteOfDay >= value) ?? 0;
  const slot = `${String(Math.floor(minute / 60)).padStart(2, "0")}00`;
  return `${parts.year}${parts.month}${parts.day}-${slot}`;
}

function dueWebSlot(slot: string): boolean {
  const key = `${SLOT_PREFIX}${journalSessionKey()}:${slot}`;
  if (localStorage.getItem(key + ":synced") === "1") return false;
  const attempts = Number(localStorage.getItem(key + ":attempts") || 0);
  if (attempts >= MAX_SLOT_ATTEMPTS) return false;
  const last = Number(localStorage.getItem(key + ":last") || 0);
  if (last && Date.now() - last < SLOT_RETRY_MS) return false;
  // Ten minute stagger, no per-event network writes.
  let hash = 2166136261;
  const seed = deviceId() + "|" + slot;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const delayMs = (hash >>> 0) % (10 * 60_000);
  const slotHour = Number(slot.slice(-4, -2));
  const slotMinute = Number(slot.slice(-2));
  const parts = vietnamParts();
  const nowMinute = (Number(parts.hour || 0) % 24) * 60 + Number(parts.minute || 0);
  const today = `${parts.year}${parts.month}${parts.day}`;
  const elapsed = (nowMinute - slotHour * 60 - slotMinute) +
    (slot.slice(0, 8) === today ? 0 : 1440);
  return elapsed * 60_000 >= delayMs;
}

function safeUrlSummary(raw: string): { origin: string; path: string; query_keys: string[] } {
  try {
    const url = new URL(raw, location.origin);
    return {
      origin: url.origin === location.origin ? "same-origin" : url.origin,
      path: url.pathname.slice(0, 240),
      query_keys: [...url.searchParams.keys()].slice(0, 20),
    };
  } catch {
    return { origin: "unknown", path: String(raw || "").split("?")[0].slice(0, 240), query_keys: [] };
  }
}

function describeElement(target: EventTarget | null): Record<string, unknown> | null {
  if (!(target instanceof Element)) return null;
  const element = target.closest("button,a,input,select,textarea,form,[role=button],[data-section],[data-workspace-section]") || target;
  const html = element as HTMLElement;
  const data: Record<string, string> = {};
  for (const key of [
    "section",
    "workspaceSection",
    "queueFilter",
    "resultFilter",
    "resolve",
    "skipBatch",
    "detail",
    "pickerAction",
    "dateTarget",
    "dateDays",
    "dashboardStatus",
    "logSource",
  ]) {
    const value = html.dataset?.[key];
    if (value) data[key] = value.slice(0, 120);
  }
  const text = (html.getAttribute("aria-label") || html.getAttribute("title") || html.textContent || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return {
    tag: element.tagName.toLowerCase(),
    id: html.id || null,
    name: element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement
      ? element.name || null
      : null,
    input_type: element instanceof HTMLInputElement ? element.type : null,
    text: text || null,
    data,
  };
}

function navigationTiming(): Record<string, unknown> | null {
  const entry = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (!entry) return null;
  return {
    type: entry.type,
    duration_ms: Math.round(entry.duration * 100) / 100,
    dom_interactive_ms: Math.round(entry.domInteractive * 100) / 100,
    dom_content_loaded_ms: Math.round(entry.domContentLoadedEventEnd * 100) / 100,
    load_event_ms: Math.round(entry.loadEventEnd * 100) / 100,
    response_start_ms: Math.round(entry.responseStart * 100) / 100,
    transfer_size_bytes: entry.transferSize,
    encoded_body_bytes: entry.encodedBodySize,
    decoded_body_bytes: entry.decodedBodySize,
  };
}

function paintTiming(): Array<Record<string, unknown>> {
  return performance.getEntriesByType("paint").slice(0, 10).map((entry) => ({
    name: entry.name,
    start_ms: Math.round(entry.startTime * 100) / 100,
  }));
}

function resourceTiming(): Record<string, unknown> {
  const rows = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  const latest = rows.slice(-120);
  const slowest = [...latest]
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 20)
    .map((entry) => ({
      ...safeUrlSummary(entry.name),
      initiator: entry.initiatorType,
      duration_ms: Math.round(entry.duration * 100) / 100,
      transfer_size_bytes: entry.transferSize,
      encoded_body_bytes: entry.encodedBodySize,
    }));
  return {
    total_entries: rows.length,
    sampled_entries: latest.length,
    sampled_transfer_bytes: latest.reduce((sum, row) => sum + Math.max(0, Number(row.transferSize || 0)), 0),
    slowest,
  };
}

function localStorageStats(): Record<string, unknown> {
  let bytes = 0;
  const keys: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key) continue;
      keys.push(key);
      const value = localStorage.getItem(key) || "";
      bytes += (key.length + value.length) * 2;
    }
  } catch {
    return { available: false };
  }
  return {
    available: true,
    key_count: keys.length,
    approximate_bytes: bytes,
    keys: keys.filter((key) => !/token|password|secret|credential|session|cookie/i.test(key)).slice(0, 60),
  };
}

// D166: summarize already-recorded telemetry at an existing log boundary only.
// No additional event listener, polling, timer, fetch or persistent journal write.
function d166UsageAudit(): Record<string, unknown> {
  const rows = new Map<string, { n: number; errors: number; samples: number; elapsed_ms: number; max_ms: number }>();
  for (const event of events) {
    if (!["API", "REALTIME", "PERF", "NETWORK", "PAGE", "SESSION", "UI"].includes(event.category)) continue;
    const safeName = /^[A-Za-z0-9_.-]{1,48}$/.test(event.name) ? event.name : "other";
    const key = event.category + ":" + safeName;
    if (!rows.has(key) && rows.size >= 75) continue;
    const row = rows.get(key) || { n: 0, errors: 0, samples: 0, elapsed_ms: 0, max_ms: 0 };
    row.n++;
    if (event.level === "ERROR") row.errors++;
    if (typeof event.duration_ms === "number" && Number.isFinite(event.duration_ms)) {
      const elapsed = Math.max(0, Math.min(120000, event.duration_ms));
      row.samples++;
      row.elapsed_ms += elapsed;
      row.max_ms = Math.max(row.max_ms, elapsed);
    }
    rows.set(key, row);
  }
  return {
    schema: "d166-web-runtime-usage-v1",
    source: "BOUNDED_LOCAL_EVENTS_NOT_PROVIDER_BILLING",
    captured_events: events.length,
    process_uptime_ms: Math.max(0, Date.now() - startedAt),
    note: "Counts limited by 420-event RAM buffer, not whole-day network traffic",
    groups: [...rows.entries()].map(([group, summary]) => ({ group, ...summary })),
  };
}

function runtimePayload(reason: string): Record<string, unknown> {
  const perf = performance as Performance & { memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number; jsHeapSizeLimit?: number } };
  const connection = (navigator as Navigator & { connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean } }).connection;
  return {
    reason,
    web_version: WEB_VERSION,
    page: {
      path: location.pathname,
      hash: location.hash,
      visibility: document.visibilityState,
      title: document.title,
      referrer_origin: document.referrer ? safeUrlSummary(document.referrer).origin : null,
    },
    browser: {
      user_agent: navigator.userAgent,
      language: navigator.language,
      languages: navigator.languages,
      online: navigator.onLine,
      hardware_concurrency: navigator.hardwareConcurrency || null,
      device_memory_gb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
      viewport: { width: window.innerWidth, height: window.innerHeight, pixel_ratio: window.devicePixelRatio },
      screen: {
        width: screen.width,
        height: screen.height,
        avail_width: screen.availWidth,
        avail_height: screen.availHeight,
        color_depth: screen.colorDepth,
      },
      connection: connection ? {
        effective_type: connection.effectiveType || null,
        downlink_mbps: connection.downlink ?? null,
        rtt_ms: connection.rtt ?? null,
        save_data: connection.saveData ?? null,
      } : null,
      memory: perf.memory ? {
        used_js_heap_bytes: perf.memory.usedJSHeapSize ?? null,
        total_js_heap_bytes: perf.memory.totalJSHeapSize ?? null,
        js_heap_limit_bytes: perf.memory.jsHeapSizeLimit ?? null,
      } : null,
    },
    performance: {
      uptime_ms: Date.now() - startedAt,
      navigation: navigationTiming(),
      paint: paintTiming(),
      resources: resourceTiming(),
      long_tasks: longTasks.slice(-80),
    },
    dom: {
      nodes: document.querySelectorAll("*").length,
      buttons: document.querySelectorAll("button").length,
      inputs: document.querySelectorAll("input,select,textarea").length,
      tables: document.querySelectorAll("table").length,
      table_rows: document.querySelectorAll("tbody tr").length,
      active_element: describeElement(document.activeElement),
    },
    storage: localStorageStats(),
    d166_usage_audit: d166UsageAudit(),
    d171_usage_audit: {
      schema: "d171-web-cumulative-v1",
      source: "RAM_EVENT_COUNTS_NOT_CLOUDFLARE_BILLING",
      coverage: "PROCESS_LIFETIME_ONLY_NO_NETWORK_OR_STORAGE_SIDE_EFFECT",
      evicted_buckets: d171UsageOverflow,
      rows: [...d171UsageBuckets.values()].map((row) => ({ ...row })),
    },
    state: sanitize(snapshotProvider()),
    journal: journalSnapshot(),
    recent_events: events.slice(-260),
  };
}

export function getWebRuntimeDiagnosticSnapshot(reason = "local_support"): Record<string, unknown> {
  return sanitize(runtimePayload(reason)) as Record<string, unknown>;
}

function rateLimitStorageKey(): string {
  return `${RATE_LIMIT_KEY_PREFIX}${journalSessionKey() || "default"}`;
}

function readRateLimitState(): { nextAttemptAtMs: number; failureStreak: number } {
  try {
    const raw = localStorage.getItem(rateLimitStorageKey());
    if (!raw) return { nextAttemptAtMs: 0, failureStreak: 0 };
    const parsed = JSON.parse(raw) as { next_attempt_at_ms?: unknown; failure_streak?: unknown };
    const nextAttemptAtMs = Number(parsed?.next_attempt_at_ms || 0);
    const failureStreak = Number(parsed?.failure_streak || 0);
    return {
      nextAttemptAtMs: Number.isFinite(nextAttemptAtMs) && nextAttemptAtMs > 0 ? nextAttemptAtMs : 0,
      failureStreak: Number.isFinite(failureStreak) && failureStreak > 0 ? Math.min(8, Math.trunc(failureStreak)) : 0,
    };
  } catch {
    return { nextAttemptAtMs: 0, failureStreak: 0 };
  }
}

function saveRateLimitState(nextAttemptAtMs: number, failureStreak: number): void {
  try {
    localStorage.setItem(rateLimitStorageKey(), JSON.stringify({
      next_attempt_at_ms: Math.max(0, Math.trunc(nextAttemptAtMs)),
      failure_streak: Math.max(0, Math.min(8, Math.trunc(failureStreak))),
    }));
  } catch { /* best-effort */ }
}

function computeWebBackoffMs(streak: number, nowMs: number, seed: string): number {
  const base = Math.min(MAX_BACKOFF_MS, SLOT_RETRY_MS * Math.pow(2, Math.max(0, Math.min(5, streak - 1))));
  const spread = base * 0.2;
  let hash = 2166136261;
  const key = `${seed}|${streak}`;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const jitter = (((hash >>> 0) % 10001) / 10000) * (spread * 2) - spread;
  return nowMs + Math.max(1000, Math.round(base + jitter));
}

const HTTP_DATE_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4})$/i;

export function parseRateLimitRetryAtMs(
  retryAfterHeader: string | null | undefined,
  retryAfterSeconds: number | null | undefined,
  existingUntilMs: number,
  streak: number,
  nowMs: number,
  seed = "web",
): number {
  let best = 0;
  const maxSafe = nowMs + MAX_SAFE_RETRY_AFTER_MS;
  const consider = (candidate: number): void => {
    if (Number.isFinite(candidate) && candidate > nowMs) {
      const safe = Math.min(candidate, maxSafe);
      if (safe > best) best = safe;
    }
  };
  if (typeof retryAfterHeader === "string" && retryAfterHeader.trim().length > 0) {
    const trimmed = retryAfterHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const secs = Number(trimmed);
      if (Number.isFinite(secs) && secs > 0) consider(nowMs + Math.min(secs * 1000, MAX_SAFE_RETRY_AFTER_MS));
    } else if (HTTP_DATE_RE.test(trimmed)) {
      const parsedDate = Date.parse(trimmed);
      if (Number.isFinite(parsedDate) && parsedDate > nowMs) consider(parsedDate);
    }
  }
  if (typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    consider(nowMs + Math.min(retryAfterSeconds * 1000, MAX_SAFE_RETRY_AFTER_MS));
  }
  if (best <= nowMs) best = computeWebBackoffMs(Math.max(1, streak), nowMs, seed);
  if (Number.isFinite(existingUntilMs) && existingUntilMs > best) best = existingUntilMs;
  const clamped = isLogQuietHour(best) ? nextLogWindowOpensAt(best).getTime() : best;
  return Math.max(clamped, Number.isFinite(existingUntilMs) ? existingUntilMs : 0);
}

async function send(
  severity: Severity,
  reason: string,
  extra?: unknown,
  options: { boundaryId?: string; traceId?: string; generatedAt?: string; sealedPayload?: Record<string, unknown> } = {},
): Promise<boolean> {
  if (!hasSession()) return false;
  // Owner quiet window, checked at the one funnel every Web log request passes
  // through and immediately before the request is built, so a manual send,
  // scheduled send, support request, retry, flush or unload cannot start a new
  // upload between 00:00 and 05:00 Vietnam. The event is still recorded durably
  // below and nothing is replayed individually after 05:00.
  if (isLogQuietHour(new Date())) {
    pushEvent({
      at: new Date().toISOString(),
      level: "INFO",
      category: "LOG",
      name: "upload_deferred_quiet_hours",
      data: { reason },
    });
    return false;
  }
  if (readRateLimitState().nextAttemptAtMs > Date.now()) {
    return false;
  }
  try {
    const identity = getSessionDiagnosticIdentity();
    const generatedAt = options.generatedAt || new Date().toISOString();
    const stableBoundary = options.boundaryId ||
      (reason.startsWith("scheduled_") ? `web:${reason}` : `web:${reason}:${generatedAt}`);
    const bundleId = await sha256Hex(
      `WEB|${deviceId()}|${identity?.user_id || "unknown"}|${identity?.session_generation || 0}|${stableBoundary}`,
    );
    const journal = ensureJournal();
    const archivedThrough = journal?.events[journal.events.length - 1]?.sequence ?? null;
    const runtimeContent = { ...(options.sealedPayload || runtimePayload(reason)), extra: sanitize(extra) };
    const contentSha256 = await sha256Hex(JSON.stringify(runtimeContent));
    // Re-check session, quiet hours, and rate-limit state right before HTTP
    // dispatch in case midnight or a concurrent 429 occurred during awaits.
    if (!hasSession()) return false;
    if (isLogQuietHour(new Date())) {
      pushEvent({
        at: new Date().toISOString(),
        level: "INFO",
        category: "LOG",
        name: "upload_deferred_quiet_hours",
        data: { reason },
      });
      return false;
    }
    const limitBeforeUpload = readRateLimitState();
    if (limitBeforeUpload.nextAttemptAtMs > Date.now()) {
      return false;
    }
    const result = await uploadRuntimeLog({
      source: "WEB",
      severity,
      reason,
      generated_at: generatedAt,
      bundle_id: bundleId,
      content_sha256: contentSha256,
      receipt_capabilities: ["archive_receipt_v2"],
      boundary_id: stableBoundary,
      trace_id: options.traceId || "",
      device: {
        device_id: deviceId(),
        label: `Web ${navigator.platform || "browser"}`,
        platform: navigator.platform || "",
        user_agent: navigator.userAgent,
      },
      payload: runtimeContent,
    });
    if (terminalArchiveReceipt(result, bundleId, contentSha256)) {
      const latestLimit = readRateLimitState();
      if (
        (latestLimit.nextAttemptAtMs > 0 || latestLimit.failureStreak > 0) &&
        latestLimit.nextAttemptAtMs <= Date.now() &&
        latestLimit.nextAttemptAtMs === limitBeforeUpload.nextAttemptAtMs &&
        latestLimit.failureStreak === limitBeforeUpload.failureStreak
      ) {
        saveRateLimitState(0, 0);
      }
      markJournalDriveSynced(archivedThrough);
      try { localStorage.removeItem(PENDING_ERROR_KEY); } catch { /* local-only */ }
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) {
      const nowMs = Date.now();
      const prev = readRateLimitState();
      const streak = Math.min(8, prev.failureStreak + 1);
      const nextAt = parseRateLimitRetryAtMs(
        error.retryAfterHeader,
        error.retryAfterSeconds,
        prev.nextAttemptAtMs,
        streak,
        nowMs,
        deviceId(),
      );
      saveRateLimitState(nextAt, streak);
    }
    pushEvent({
      at: new Date().toISOString(),
      level: "ERROR",
      category: "LOG",
      name: "upload_failed",
      data: error instanceof Error ? { message: error.message } : String(error),
    });
    return false;
  }
}

export async function sendWebRuntimeLog(reason = "manual", severity: Severity = "INFO", extra?: unknown): Promise<boolean> {
  runtimeLogEvent(`Gửi log: ${reason}`, severity, extra);
  return send(severity, reason, extra);
}

function supportRequestDedupeKey(requestId: string): string {
  return `${SUPPORT_REQUEST_PREFIX}${journalSessionKey()}:${requestId}`;
}

function deterministicSupportJitterMs(requestId: string): number {
  const seed = `${deviceId()}|${requestId}`;
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  // Spread up to three minutes across online sessions for a global request.
  return (hash >>> 0) % 180001;
}

export function queueWebSupportLogRequest(metadata: Record<string, unknown> | undefined): void {
  if (!hasSession()) return;
  const requestId = String(metadata?.request_id || "").trim();
  const traceId = String(metadata?.trace_id || requestId).trim();
  const issuedAtMs = Math.trunc(Number(metadata?.issued_at_ms || 0));
  const expiresAtMs = Math.trunc(Number(metadata?.expires_at_ms || 0));
  const now = Date.now();
  if (
    !/^support-[A-Za-z0-9]{16,80}$/.test(requestId) ||
    !/^[A-Za-z0-9._:-]{1,180}$/.test(traceId) ||
    issuedAtMs <= 0 ||
    expiresAtMs <= now ||
    expiresAtMs > issuedAtMs + 5 * 60_000
  ) return;

  const dedupeKey = supportRequestDedupeKey(requestId);
  if (localStorage.getItem(dedupeKey) === "1" || supportRequestsInFlight.has(dedupeKey)) return;
  supportRequestsInFlight.add(dedupeKey);
  const jitterMs = deterministicSupportJitterMs(requestId);

  window.setTimeout(() => {
    if (!hasSession() || Date.now() >= expiresAtMs) {
      supportRequestsInFlight.delete(dedupeKey);
      return;
    }
    void send(
      "INFO",
      "global_support_request",
      {
        request_id: requestId,
        support_request: true,
        responder_jitter_ms: jitterMs,
      },
      { boundaryId: `support:${requestId}`, traceId },
    ).then((accepted) => {
      if (accepted) {
        try { localStorage.setItem(dedupeKey, "1"); } catch { /* diagnostics-only */ }
      }
    }).finally(() => {
      supportRequestsInFlight.delete(dedupeKey);
    });
  }, jitterMs);
}

function rememberError(reason: string, detail: unknown): void {
  try {
    localStorage.setItem(PENDING_ERROR_KEY, JSON.stringify({
      at: new Date().toISOString(),
      reason,
      detail: sanitize(detail),
    }).slice(0, 48_000));
  } catch { /* storage unavailable */ }
}

function recordRuntimeError(reason: string, detail: unknown): void {
  // Error is preserved locally, never uploaded on the error event.
  runtimeLogEvent(reason, "ERROR", detail);
  rememberError(reason, detail);
}

export async function maybeSendScheduledWebLog(): Promise<void> {
  if (!hasSession() || scheduledSendInFlight) return;
  // A turn suppressed by the quiet window is not an attempt: do not spend the
  // slot's retry budget or stamp :last before the funnel has admitted the send.
  if (isLogQuietHour(new Date())) return;
  if (readRateLimitState().nextAttemptAtMs > Date.now()) return;
  scheduledSendInFlight = true;
  try {
    const slot = currentSlotKey();
    if (!slot) return;
    if (!dueWebSlot(slot)) return;
    const slotIdentity = `${journalSessionKey()}:${slot}`;
    const key = `${SLOT_PREFIX}${slotIdentity}`;
    localStorage.setItem(key + ":attempts", String(Number(localStorage.getItem(key + ":attempts") || 0) + 1));
    localStorage.setItem(key + ":last", String(Date.now()));
    // Freeze a sanitized, immutable payload until Service confirms durable staging.
    // A retry with the same bundle_id must not contain new events/timestamps.
    const snapshotKey = key + ":sealed";
    const cached = localStorage.getItem(snapshotKey);
    let sealed: { generatedAt: string; payload: Record<string, unknown> };
    try {
      const parsed = cached ? JSON.parse(cached) as typeof sealed : null;
      sealed = parsed?.generatedAt && parsed?.payload
        ? parsed
        : { generatedAt: new Date().toISOString(), payload: runtimePayload(`scheduled_${slot}`) };
      if (!cached) localStorage.setItem(snapshotKey, JSON.stringify(sealed));
    } catch {
      // Storage quota failure: leave the source journal intact and avoid a
      // non-idempotent retry with an existing bundle ID.
      return;
    }
    const archived = await send("INFO", `scheduled_${slot}`, undefined, {
      boundaryId: `web:scheduled:${slot}`,
      generatedAt: sealed.generatedAt,
      sealedPayload: sealed.payload,
    });
    if (archived) {
      localStorage.setItem(key + ":synced", "1");
      localStorage.removeItem(snapshotKey);
    }
    // Otherwise the same stable bundle ID is retried, at most every 15 min.
    // The next two-hour boundary still reattempts local journal/archive catch-up.
  } catch {
    // Local diagnostics must never affect Web operation or authentication.
  } finally {
    scheduledSendInFlight = false;
  }
}

function installPerformanceObservers(): void {
  try {
    const supported = (PerformanceObserver as typeof PerformanceObserver & { supportedEntryTypes?: string[] }).supportedEntryTypes || [];
    if (supported.includes("longtask")) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          while (longTasks.length >= MAX_LONG_TASKS) longTasks.shift();
          longTasks.push({
            at: new Date().toISOString(),
            start_ms: Math.round(entry.startTime * 100) / 100,
            duration_ms: Math.round(entry.duration * 100) / 100,
            name: redactText(entry.name || "longtask"),
          });
          if (entry.duration >= 100) {
            runtimeLogMetric("PERF", "long_task", { start_ms: entry.startTime }, entry.duration);
          }
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
    }
  } catch {
    // PerformanceObserver support varies by browser; logging must never block the product.
  }
}

export function initWebRuntimeLogging(provider: SnapshotProvider): void {
  snapshotProvider = provider;
  if (initialized) return;
  initialized = true;
  installPerformanceObservers();

  window.addEventListener("error", (event) => {
    recordRuntimeError("window_error", {
      message: event.message,
      filename: safeUrlSummary(event.filename || "").path,
      line: event.lineno,
      column: event.colno,
      stack: event.error instanceof Error ? event.error.stack : null,
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason instanceof Error
      ? { message: event.reason.message, stack: event.reason.stack }
      : event.reason;
    recordRuntimeError("unhandled_promise_rejection", reason);
  });

  window.addEventListener("supra:api-telemetry", (event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail || {};
    runtimeLogMetric(
      "API",
      String(detail.name || "request"),
      detail,
      Number(detail.duration_ms || 0),
      detail.error ? "ERROR" : "INFO",
    );
  });

  window.addEventListener("supra:ui-telemetry", (event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail || {};
    runtimeLogMetric(
      "UI",
      String(detail.name || "interaction"),
      detail,
      Number(detail.duration_ms || 0),
      detail.error ? "ERROR" : "INFO",
    );
  });

  window.addEventListener("supra:realtime-status", (event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail || {};
    runtimeLogMetric("REALTIME", "status", detail);
  });

  window.addEventListener("supra:realtime-telemetry", (event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail || {};
    runtimeLogMetric(
      "REALTIME",
      String(detail.name || "activity"),
      detail,
      Number(detail.duration_ms || 0),
      detail.error ? "ERROR" : "INFO",
    );
  });

  document.addEventListener("click", (event) => {
    const target = describeElement(event.target);
    if (target) runtimeLogMetric("UI_INPUT", "click", target);
  }, true);

  document.addEventListener("submit", (event) => {
    const target = describeElement(event.target);
    if (target) runtimeLogMetric("UI_INPUT", "submit", target);
  }, true);

  document.addEventListener("change", (event) => {
    const target = describeElement(event.target);
    if (target) runtimeLogMetric("UI_INPUT", "change", target);
  }, true);

  window.addEventListener("online", () => {
    runtimeLogMetric("NETWORK", "online");
    void maybeSendScheduledWebLog();
  });
  window.addEventListener("offline", () => runtimeLogMetric("NETWORK", "offline"));
  window.addEventListener("hashchange", () => runtimeLogMetric("NAVIGATION", "hashchange", { hash: location.hash }));
  window.addEventListener("popstate", () => runtimeLogMetric("NAVIGATION", "popstate", { hash: location.hash }));
  document.addEventListener("visibilitychange", () => {
    runtimeLogMetric("PAGE", "visibility", { visibility: document.visibilityState });
    if (document.visibilityState === "visible") void maybeSendScheduledWebLog();
  });
  window.addEventListener("supra:session-changed", () => {
    if (journalPersistTimer != null) {
      window.clearTimeout(journalPersistTimer);
      journalPersistTimer = null;
    }
    persistJournalNow();
    journalKey = "";
    journalState = null;
    runtimeLogMetric("SESSION", "changed");
    void maybeSendScheduledWebLog();
  });

  window.setInterval(() => void maybeSendScheduledWebLog(), 60_000);
  runtimeLogMetric("SESSION", "logger_initialized", { device_id: deviceId() });
  void maybeSendScheduledWebLog();
}
