// Pure scope rules for an AI log-read grant and shared effective-time contract.
// Kept out of the Durable Object route file so boundaries (effective time,
// legacy vs full-history grants, sources, data window, budgets, expiry,
// revocation) can be tested without a live Core.

export const AI_GRANT_MAX_TTL_MS = 30 * 86_400_000;
export const AI_GRANT_MAX_RECORDS = 200_000;
export const AI_GRANT_MAX_DOWNLOADS = 20;
export const AI_GRANT_READ_WINDOW_MS = 31 * 86_400_000;
export const AI_GRANT_MAX_PAGE = 200;
export const AI_GRANT_MAX_OFFSET = 2_000;

export const AI_GRANT_SOURCES = ["WEB", "ANDROID", "LAUNCHER", "AGENT", "MANAGER"] as const;
export const AI_GRANT_SCOPED_MODE = "SCOPED" as const;
export const AI_GRANT_FULL_HISTORY_MODE = "FULL_R2_HISTORY" as const;
export type AiGrantMode = typeof AI_GRANT_SCOPED_MODE | typeof AI_GRANT_FULL_HISTORY_MODE;

export type EffectiveTimeSource = "GENERATED_AT" | "RECEIVED_AT_FALLBACK" | "INVALID_BOTH";
export const TIME_FALLBACK_REASON_GENERATED = "MISSING_OR_INVALID_GENERATED_AT";
export const TIME_FALLBACK_REASON_BOTH = "MISSING_OR_INVALID_BOTH";

export type ResolvedEffectiveTime = {
  effectiveAt: string | null;
  effectiveMs: number | null;
  effectiveTimeSource: EffectiveTimeSource;
  timeFallbackReason: string | null;
  timeAnomaly: boolean;
};

// Strict calendar-aware timestamp parser. Rejects missing, non-ISO, timezone-less
// ambiguous strings (except SQLite UTC "YYYY-MM-DD HH:MM:SS"), and impossible
// calendar dates like 2026-02-31 that V8 Date.parse silently rolls over.
export function parseStrictTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(text);
  const sqlite = !iso ? /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text) : null;
  const match = iso || sqlite;
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) return null;
  const msPart = iso && match[7] ? Number(match[7].padEnd(3, "0").slice(0, 3)) : 0;
  let offsetMs = 0;
  if (iso && match[8] !== "Z") {
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH > 14 || offM > 59) return null;
    const sign = match[9] === "-" ? -1 : 1;
    offsetMs = sign * (offH * 60 + offM) * 60_000;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, msPart) - offsetMs;
  return Number.isFinite(ms) ? ms : null;
}

// Single business-time contract across Web, API, ZIP, AI and CLI:
// 1. Valid generated_at wins (never replaced by received_at).
// 2. Only when generated_at is missing or invalid, fall back to valid received_at
//    and expose RECEIVED_AT_FALLBACK explicitly.
// 3. When both are missing/invalid, report INVALID_BOTH (never fabricate Date.now()).
export function resolveEffectiveTimestamp(generatedAt: unknown, receivedAt: unknown): ResolvedEffectiveTime {
  const genMs = parseStrictTimestampMs(generatedAt);
  if (genMs !== null) {
    return {
      effectiveAt: new Date(genMs).toISOString(),
      effectiveMs: genMs,
      effectiveTimeSource: "GENERATED_AT",
      timeFallbackReason: null,
      timeAnomaly: false,
    };
  }
  const recMs = parseStrictTimestampMs(receivedAt);
  if (recMs !== null) {
    return {
      effectiveAt: new Date(recMs).toISOString(),
      effectiveMs: recMs,
      effectiveTimeSource: "RECEIVED_AT_FALLBACK",
      timeFallbackReason: TIME_FALLBACK_REASON_GENERATED,
      timeAnomaly: false,
    };
  }
  return {
    effectiveAt: null,
    effectiveMs: null,
    effectiveTimeSource: "INVALID_BOTH",
    timeFallbackReason: TIME_FALLBACK_REASON_BOTH,
    timeAnomaly: true,
  };
}

export type AiGrantScope = {
  grantId: string;
  label: string;
  grantMode: AiGrantMode;
  sources: string[];
  dataFrom: string | null;
  dataTo: string | null;
  maxRecords: number | null;
  maxDownloads: number | null;
  recordCount: number;
  downloadCount: number;
  expiresAt: string;
  expiresMs: number;
  status: "ACTIVE" | "EXPIRED" | "REVOKED";
  lastUsedAt: string | null;
  useCount: number;
  createdAt: string;
  actorId: string;
  rotatedAt: string | null;
  revokedAt: string | null;
};

export type AiGrantRow = Record<string, unknown>;

function positiveInt(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

// A source list must be a non-empty set of known R2 sources; anything unknown
// (including AUDIT), duplicated or empty is refused rather than silently narrowed.
export function aiGrantSources(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length) return [];
  const sources = raw.map((value) => String(value || "").trim().toUpperCase());
  if (new Set(sources).size !== sources.length) return [];
  if (!sources.every((value) => (AI_GRANT_SOURCES as readonly string[]).includes(value))) return [];
  return [...sources].sort();
}

export function aiGrantInput(body: Record<string, unknown>, nowMs = Date.now()): {
  grantId: string; label: string; tokenHash: string; actorId: string; grantMode: AiGrantMode; sources: string[];
  dataFrom: string | null; dataTo: string | null; maxRecords: number | null; maxDownloads: number | null; expiresAt: string;
} | null {
  const grantId = String(body.grant_id || "").trim();
  const label = String(body.label || "").trim();
  const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
  const actorId = String(body.actor_id || "").trim();
  const expiresMs = parseStrictTimestampMs(body.expires_at);
  if (!/^[A-Za-z0-9-]{8,128}$/.test(grantId) || !/^[\p{L}\p{N} ._:-]{3,80}$/u.test(label) || !/^[a-f0-9]{64}$/.test(tokenHash)) return null;
  if (!actorId || actorId.length > 128) return null;
  if (expiresMs === null || expiresMs <= nowMs || expiresMs > nowMs + AI_GRANT_MAX_TTL_MS) return null;

  // Fail closed: omitted, null or blank grant_mode always selects SCOPED, so an
  // older client or missing field can never escalate into FULL_R2_HISTORY.
  const rawMode = body.grant_mode === undefined || body.grant_mode === null ? "" : String(body.grant_mode).trim().toUpperCase();
  if (rawMode && rawMode !== AI_GRANT_SCOPED_MODE && rawMode !== AI_GRANT_FULL_HISTORY_MODE) return null;
  const grantMode: AiGrantMode = rawMode === AI_GRANT_FULL_HISTORY_MODE ? AI_GRANT_FULL_HISTORY_MODE : AI_GRANT_SCOPED_MODE;

  if (grantMode === AI_GRANT_FULL_HISTORY_MODE) {
    const allFive = [...AI_GRANT_SOURCES].sort();
    if (body.sources !== undefined) {
      const provided = aiGrantSources(body.sources);
      if (provided.length !== allFive.length || !allFive.every((s, idx) => provided[idx] === s)) return null;
    }
    return {
      grantId, label, tokenHash, actorId, grantMode,
      sources: allFive,
      dataFrom: null, dataTo: null,
      maxRecords: null, maxDownloads: null,
      expiresAt: new Date(expiresMs).toISOString(),
    };
  }

  const sources = aiGrantSources(body.sources);
  const fromMs = parseStrictTimestampMs(body.data_from);
  const toMs = parseStrictTimestampMs(body.data_to);
  const maxRecords = positiveInt(body.max_records, 1, AI_GRANT_MAX_RECORDS);
  const maxDownloads = positiveInt(body.max_downloads, 1, AI_GRANT_MAX_DOWNLOADS);
  if (!sources.length) return null;
  if (fromMs === null || toMs === null || toMs <= fromMs) return null;
  if (maxRecords === null || maxDownloads === null) return null;
  return {
    grantId, label, tokenHash, actorId, grantMode: AI_GRANT_SCOPED_MODE, sources,
    dataFrom: new Date(fromMs).toISOString(),
    dataTo: new Date(toMs).toISOString(),
    maxRecords, maxDownloads,
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

export function aiGrantScope(row: AiGrantRow, nowMs = Date.now()): AiGrantScope {
  const expiresAt = String(row.expires_at || "");
  const revokedAt = row.revoked_at ? String(row.revoked_at) : null;
  const expiresMs = parseStrictTimestampMs(expiresAt) ?? Number.NaN;
  const status: AiGrantScope["status"] = revokedAt ? "REVOKED" : !Number.isFinite(expiresMs) || expiresMs <= nowMs ? "EXPIRED" : "ACTIVE";
  const rawMode = String(row.grant_mode || "").trim().toUpperCase();
  const grantMode: AiGrantMode = rawMode === AI_GRANT_FULL_HISTORY_MODE ? AI_GRANT_FULL_HISTORY_MODE : AI_GRANT_SCOPED_MODE;
  const sources = aiGrantSources(JSON.parse(String(row.sources_json || "[]")));
  if (grantMode === AI_GRANT_FULL_HISTORY_MODE) {
    return {
      grantId: String(row.grant_id || ""),
      label: String(row.label || ""),
      grantMode,
      sources,
      dataFrom: null,
      dataTo: null,
      maxRecords: null,
      maxDownloads: null,
      recordCount: Number(row.record_count || 0),
      downloadCount: Number(row.download_count || 0),
      expiresAt, expiresMs, status,
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
      useCount: Number(row.use_count || 0),
      createdAt: String(row.created_at || ""),
      actorId: String(row.actor_id || ""),
      rotatedAt: row.rotated_at ? String(row.rotated_at) : null,
      revokedAt,
    };
  }
  const fromMs = parseStrictTimestampMs(row.data_from);
  const toMs = parseStrictTimestampMs(row.data_to);
  return {
    grantId: String(row.grant_id || ""),
    label: String(row.label || ""),
    grantMode: AI_GRANT_SCOPED_MODE,
    sources,
    dataFrom: fromMs !== null ? new Date(fromMs).toISOString() : null,
    dataTo: toMs !== null ? new Date(toMs).toISOString() : null,
    maxRecords: positiveInt(row.max_records, 1, AI_GRANT_MAX_RECORDS) ?? 0,
    maxDownloads: positiveInt(row.max_downloads, 1, AI_GRANT_MAX_DOWNLOADS) ?? 0,
    recordCount: Number(row.record_count || 0),
    downloadCount: Number(row.download_count || 0),
    expiresAt, expiresMs, status,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    useCount: Number(row.use_count || 0),
    createdAt: String(row.created_at || ""),
    actorId: String(row.actor_id || ""),
    rotatedAt: row.rotated_at ? String(row.rotated_at) : null,
    revokedAt,
  };
}

// The public shape never carries the token hash or any bucket key, so neither can
// leak through the Web UI, an audit row or an AI report.
export function aiGrantPublic(scope: AiGrantScope): Record<string, unknown> {
  const full = scope.grantMode === AI_GRANT_FULL_HISTORY_MODE;
  return {
    grant_id: scope.grantId, label: scope.label, grant_mode: scope.grantMode,
    unlimited_history: full, unlimited_records: full, unlimited_downloads: full,
    sources: scope.sources,
    data_from: scope.dataFrom, data_to: scope.dataTo,
    max_records: scope.maxRecords, used_records: scope.recordCount,
    max_downloads: scope.maxDownloads, used_downloads: scope.downloadCount,
    expires_at: scope.expiresAt, status: scope.status,
    last_used_at: scope.lastUsedAt, use_count: scope.useCount,
    created_at: scope.createdAt, rotated_at: scope.rotatedAt, revoked_at: scope.revokedAt,
  };
}

export type AiReadQuery = {
  from: string; to: string; source: string; limit: number; offset: number; cursor: string; asOf: string;
  severity: string; deviceAlias: string; appVersion: string; shiftCode: string;
};

// Clamps a requested read to the grant. A request outside the granted sources or
// outside the granted data window is refused, never widened to the grant itself.
// Full-history grants allow any valid per-request 31-day window across the 5 R2
// sources while preserving per-request pagination and safety caps.
export function aiGrantReadQuery(
  scope: AiGrantScope,
  body: Record<string, unknown>,
  patterns: { version: RegExp; shift: RegExp },
): { query: AiReadQuery } | { error: string } {
  const full = scope.grantMode === AI_GRANT_FULL_HISTORY_MODE;
  const source = String(body.source || "").trim().toUpperCase();
  if (source) {
    if (!scope.sources.includes(source)) return { error: "AI_GRANT_SOURCE_FORBIDDEN" };
  } else if (!full || !scope.sources.length) {
    return { error: "AI_GRANT_SOURCE_FORBIDDEN" };
  }
  const requestedFrom = parseStrictTimestampMs(body.from);
  const requestedTo = parseStrictTimestampMs(body.to);
  if (requestedFrom === null || requestedTo === null || requestedTo <= requestedFrom) return { error: "INVALID_AI_READ_QUERY" };
  // Per-request safety window applies to every grant mode so an AI reader
  // cannot ask for everything in a single unbounded call.
  if (requestedTo - requestedFrom > AI_GRANT_READ_WINDOW_MS) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
  let fromMs = requestedFrom;
  let toMs = requestedTo;
  if (!full) {
    const grantFrom = parseStrictTimestampMs(scope.dataFrom);
    const grantTo = parseStrictTimestampMs(scope.dataTo);
    if (grantFrom === null || grantTo === null) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
    fromMs = Math.max(requestedFrom, grantFrom);
    toMs = Math.min(requestedTo, grantTo);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
    if (toMs - fromMs > AI_GRANT_READ_WINDOW_MS) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
  }
  const asOfRaw = String(body.as_of ?? "").trim();
  let asOf = "";
  if (asOfRaw) {
    const asOfMs = parseStrictTimestampMs(asOfRaw);
    if (asOfMs === null) return { error: "INVALID_AI_READ_QUERY" };
    asOf = new Date(asOfMs).toISOString();
  }
  const limit = Number(body.limit ?? AI_GRANT_MAX_PAGE);
  if (!Number.isInteger(limit) || limit < 1 || limit > AI_GRANT_MAX_PAGE) return { error: "INVALID_AI_READ_QUERY" };
  // A numeric cursor keeps the original bounded offset contract. A k1 cursor
  // carries the last row's (effective_at, log_id) so a reader can continue past
  // the offset ceiling without a larger page and without skipping equal-timestamp
  // rows. Scoped grants still enforce cumulative budgets before every page.
  const cursorRaw = String(body.cursor ?? "").trim();
  let offset = 0;
  let cursor = "";
  if (cursorRaw) {
    if (/^\d{1,12}$/.test(cursorRaw)) {
      offset = Number(cursorRaw);
      if (!Number.isInteger(offset) || offset < 0 || offset > AI_GRANT_MAX_OFFSET) return { error: "INVALID_AI_READ_QUERY" };
    } else if (/^k1:\d{1,16}:local_[a-f0-9]{32}$/.test(cursorRaw)) {
      const ms = Number(cursorRaw.slice(3).split(":")[0]);
      if (!Number.isFinite(ms) || ms < 0 || ms > 8_640_000_000_000_000) return { error: "INVALID_AI_READ_QUERY" };
      cursor = cursorRaw;
    } else return { error: "INVALID_AI_READ_QUERY" };
  }
  const severity = String(body.severity || "").trim().toUpperCase();
  if (severity && severity !== "INFO" && severity !== "ERROR") return { error: "INVALID_AI_READ_QUERY" };
  const deviceAliasRaw = String(body.device_alias || "").trim();
  const deviceAlias = deviceAliasRaw.toUpperCase() === "UNKNOWN" ? "UNKNOWN" : deviceAliasRaw.toLowerCase();
  if (deviceAlias && !/^[A-Za-z0-9._:+-]{1,160}$/.test(deviceAlias)) return { error: "INVALID_AI_READ_QUERY" };
  const appVersion = String(body.app_version || "").trim();
  const shiftCode = String(body.shift_code || "").trim().toUpperCase();
  if (appVersion && !patterns.version.test(appVersion)) return { error: "INVALID_AI_READ_QUERY" };
  if (shiftCode && !patterns.shift.test(shiftCode)) return { error: "INVALID_AI_READ_QUERY" };
  return { query: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), source, limit, offset, cursor, asOf, severity, deviceAlias, appVersion, shiftCode } };
}

// Scoped grants enforce cumulative budgets; full-history grants have no total
// record or download cap while still counting usage and keeping per-request limits.
export function aiGrantCanReadRecords(scope: AiGrantScope, records: number): boolean {
  if (!Number.isInteger(records) || records < 0) return false;
  if (scope.grantMode === AI_GRANT_FULL_HISTORY_MODE) return true;
  return scope.maxRecords !== null && scope.maxRecords > 0 && scope.recordCount + records <= scope.maxRecords;
}

export function aiGrantCanDownload(scope: AiGrantScope): boolean {
  if (scope.grantMode === AI_GRANT_FULL_HISTORY_MODE) return true;
  return scope.maxDownloads !== null && scope.maxDownloads > 0 && scope.downloadCount + 1 <= scope.maxDownloads;
}

// Legacy SCOPED grants preserve BOTH their original received_at boundary and the
// effective_at business-date boundary so switching date semantics can never widen
// an existing key's scope. FULL_R2_HISTORY grants allow all stored history (and
// new arrivals while active) for the 5 R2 sources only.
export function aiGrantRecordAllowed(
  scope: AiGrantScope,
  record: { source?: unknown; effective_at?: unknown; generated_at?: unknown; received_at?: unknown },
): boolean {
  const source = String(record.source || "").toUpperCase();
  if (!scope.sources.includes(source)) return false;
  if (scope.grantMode === AI_GRANT_FULL_HISTORY_MODE) return true;
  if (!scope.dataFrom || !scope.dataTo) return false;
  const effectiveMs = parseStrictTimestampMs(record.effective_at)
    ?? resolveEffectiveTimestamp(record.generated_at, record.received_at).effectiveMs;
  const receivedMs = parseStrictTimestampMs(record.received_at);
  if (effectiveMs === null || receivedMs === null) return false;
  const effectiveIso = new Date(effectiveMs).toISOString();
  const receivedIso = new Date(receivedMs).toISOString();
  return effectiveIso >= scope.dataFrom && effectiveIso < scope.dataTo
    && receivedIso >= scope.dataFrom && receivedIso < scope.dataTo;
}
