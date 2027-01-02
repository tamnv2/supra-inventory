// Pure scope rules for an AI log-read grant. Kept out of the Durable Object
// route file so the boundary (sources, data window, record and download budgets,
// expiry, revocation) can be tested without a live Core.

export const AI_GRANT_MAX_TTL_MS = 30 * 86_400_000;
export const AI_GRANT_MAX_RECORDS = 200_000;
export const AI_GRANT_MAX_DOWNLOADS = 20;
export const AI_GRANT_READ_WINDOW_MS = 31 * 86_400_000;
export const AI_GRANT_MAX_PAGE = 200;
export const AI_GRANT_MAX_OFFSET = 2_000;

export const AI_GRANT_SOURCES = ["WEB", "ANDROID", "LAUNCHER", "AGENT", "MANAGER"] as const;

export type AiGrantScope = {
  grantId: string;
  label: string;
  sources: string[];
  dataFrom: string;
  dataTo: string;
  maxRecords: number;
  maxDownloads: number;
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
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}

// A source list must be a non-empty set of known sources; anything unknown,
// duplicated or empty is refused rather than silently narrowed.
export function aiGrantSources(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length) return [];
  const sources = raw.map((value) => String(value || "").trim().toUpperCase());
  if (new Set(sources).size !== sources.length) return [];
  if (!sources.every((value) => (AI_GRANT_SOURCES as readonly string[]).includes(value))) return [];
  return [...sources].sort();
}

export function aiGrantInput(body: Record<string, unknown>, nowMs = Date.now()): {
  grantId: string; label: string; tokenHash: string; actorId: string; sources: string[];
  dataFrom: string; dataTo: string; maxRecords: number; maxDownloads: number; expiresAt: string;
} | null {
  const grantId = String(body.grant_id || "").trim();
  const label = String(body.label || "").trim();
  const tokenHash = String(body.token_sha256 || "").trim().toLowerCase();
  const actorId = String(body.actor_id || "").trim();
  const sources = aiGrantSources(body.sources);
  const fromMs = Date.parse(String(body.data_from || ""));
  const toMs = Date.parse(String(body.data_to || ""));
  const expiresMs = Date.parse(String(body.expires_at || ""));
  const maxRecords = positiveInt(body.max_records, 1, AI_GRANT_MAX_RECORDS);
  const maxDownloads = positiveInt(body.max_downloads, 1, AI_GRANT_MAX_DOWNLOADS);
  if (!/^[A-Za-z0-9-]{8,128}$/.test(grantId) || !/^[\p{L}\p{N} ._:-]{3,80}$/u.test(label) || !/^[a-f0-9]{64}$/.test(tokenHash)) return null;
  if (!actorId || actorId.length > 128 || !sources.length) return null;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return null;
  if (maxRecords === null || maxDownloads === null) return null;
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs || expiresMs > nowMs + AI_GRANT_MAX_TTL_MS) return null;
  return {
    grantId, label, tokenHash, actorId, sources,
    dataFrom: new Date(fromMs).toISOString(),
    dataTo: new Date(toMs).toISOString(),
    maxRecords, maxDownloads,
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

export function aiGrantScope(row: AiGrantRow, nowMs = Date.now()): AiGrantScope {
  const expiresAt = String(row.expires_at || "");
  const revokedAt = row.revoked_at ? String(row.revoked_at) : null;
  const expiresMs = Date.parse(expiresAt);
  const status: AiGrantScope["status"] = revokedAt ? "REVOKED" : !Number.isFinite(expiresMs) || expiresMs <= nowMs ? "EXPIRED" : "ACTIVE";
  return {
    grantId: String(row.grant_id || ""),
    label: String(row.label || ""),
    sources: aiGrantSources(JSON.parse(String(row.sources_json || "[]"))),
    dataFrom: String(row.data_from || ""),
    dataTo: String(row.data_to || ""),
    maxRecords: Number(row.max_records || 0),
    maxDownloads: Number(row.max_downloads || 0),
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
  return {
    grant_id: scope.grantId, label: scope.label, sources: scope.sources,
    data_from: scope.dataFrom, data_to: scope.dataTo,
    max_records: scope.maxRecords, used_records: scope.recordCount,
    max_downloads: scope.maxDownloads, used_downloads: scope.downloadCount,
    expires_at: scope.expiresAt, status: scope.status,
    last_used_at: scope.lastUsedAt, use_count: scope.useCount,
    created_at: scope.createdAt, rotated_at: scope.rotatedAt, revoked_at: scope.revokedAt,
  };
}

export type AiReadQuery = {
  from: string; to: string; source: string; limit: number; offset: number; cursor: string;
  severity: string; deviceAlias: string; appVersion: string; shiftCode: string;
};

// Clamps a requested read to the grant. A request outside the granted sources or
// outside the granted data window is refused, never widened to the grant itself:
// an AI reader must not learn more than it asked for and was allowed.
export function aiGrantReadQuery(
  scope: AiGrantScope,
  body: Record<string, unknown>,
  patterns: { version: RegExp; shift: RegExp },
): { query: AiReadQuery } | { error: string } {
  const source = String(body.source || "").trim().toUpperCase();
  if (!scope.sources.includes(source)) return { error: "AI_GRANT_SOURCE_FORBIDDEN" };
  const requestedFrom = Date.parse(String(body.from || ""));
  const requestedTo = Date.parse(String(body.to || ""));
  const grantFrom = Date.parse(scope.dataFrom);
  const grantTo = Date.parse(scope.dataTo);
  if (!Number.isFinite(requestedFrom) || !Number.isFinite(requestedTo) || !Number.isFinite(grantFrom) || !Number.isFinite(grantTo)) return { error: "INVALID_AI_READ_QUERY" };
  if (requestedTo <= requestedFrom) return { error: "INVALID_AI_READ_QUERY" };
  // A request for more than one server window is refused rather than trimmed, so
  // an AI reader cannot ask for everything and receive it in a single call.
  if (requestedTo - requestedFrom > AI_GRANT_READ_WINDOW_MS) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
  const fromMs = Math.max(requestedFrom, grantFrom);
  const toMs = Math.min(requestedTo, grantTo);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
  if (toMs - fromMs > AI_GRANT_READ_WINDOW_MS) return { error: "AI_GRANT_WINDOW_FORBIDDEN" };
  const limit = Number(body.limit ?? AI_GRANT_MAX_PAGE);
  if (!Number.isInteger(limit) || limit < 1 || limit > AI_GRANT_MAX_PAGE) return { error: "INVALID_AI_READ_QUERY" };
  // A numeric cursor keeps the original bounded offset contract. A k1 cursor
  // carries the last row's (received_at, log_id) so a reader can continue past
  // the offset ceiling without a larger page and without skipping equal-timestamp
  // rows. The grant's record budget is still checked before every page.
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
  return { query: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), source, limit, offset, cursor, severity, deviceAlias, appVersion, shiftCode } };
}

// The record budget is cumulative for the life of the grant, so paginating or
// replaying a request can never buy extra reads.
export function aiGrantCanReadRecords(scope: AiGrantScope, records: number): boolean {
  return Number.isInteger(records) && records >= 0 && scope.recordCount + records <= scope.maxRecords;
}

export function aiGrantCanDownload(scope: AiGrantScope): boolean {
  return scope.downloadCount + 1 <= scope.maxDownloads;
}

export function aiGrantRecordAllowed(scope: AiGrantScope, record: { source?: unknown; received_at?: unknown }): boolean {
  const source = String(record.source || "").toUpperCase();
  const receivedAt = String(record.received_at || "");
  if (!scope.sources.includes(source)) return false;
  return receivedAt >= scope.dataFrom && receivedAt < scope.dataTo;
}
