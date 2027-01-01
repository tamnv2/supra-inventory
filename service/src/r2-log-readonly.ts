export type R2LogSource = "WEB" | "ANDROID" | "AGENT" | "LAUNCHER" | "MANAGER";
export type R2LogSeverity = "INFO" | "ERROR" | "CRASH";

export interface R2LogRecord {
  id: string; source: R2LogSource; receivedAt: string; generatedAt?: string;
  deviceId?: string; appVersion?: string; severity: R2LogSeverity; sessionId?: string; shift?: string;
  contentSizeBytes: number; contentSha256: string; objectKey: string;
}
export interface R2LogQuery {
  from: string; to: string; sources?: R2LogSource[]; deviceId?: string; appVersion?: string;
  severities?: R2LogSeverity[]; sessionId?: string; shift?: string; cursor?: string; limit?: number;
}
export interface R2LogPage { records: R2LogRecord[]; cursor?: string; }

// read() MUST return the decompressed logical payload. The caller verifies contentSha256 on that payload,
// so R2 content encoding or an object ETag can never substitute for the receipt checksum.
export interface R2LogStore {
  list(query: Required<R2LogQuery>): Promise<R2LogPage>;
  read(record: R2LogRecord): Promise<{ decompressedBody: Uint8Array } | null>;
}
export interface R2LogAuditEntry {
  exportId: string; capabilityId: string; actorId: string; action: "LIST" | "READ" | "EXPORT" | "EXPORT_BLOCKED" | "REVOKE";
  queryFingerprint: string; recordCount: number; byteCount: number; createdAt: string;
}
export interface R2LogAudit { record(entry: R2LogAuditEntry): Promise<void>; revokeExport(exportId: string, actorId: string, reason: string): Promise<boolean>; }

// The API integration must use its Worker-side short-TTL capability issuer. This helper never creates,
// stores, or accepts a ROOT/R2 credential directly.
export interface R2LogCapability { actorId: string; role: string; capabilityId: string; expiresAtMs: number; }
export interface R2LogCapabilityAuthority { validate(token: string, requiredScope: "r2-logs:read"): Promise<R2LogCapability | null>; revoke(capabilityId: string, actorId: string, reason: string): Promise<boolean>; }

export const ROOT_LOG_LIMITS = { maxDays: 31, maxRecords: 2_000, maxExportBytes: 10 * 1024 * 1024, maxChunkBytes: 2 * 1024 * 1024, maxCapabilityTtlMs: 15 * 60_000 } as const;
type NormalizedQuery = Required<R2LogQuery>;
export type PublicR2LogRecord = Omit<R2LogRecord, "objectKey">;
export interface R2LogExportChunk { index: number; recordIds: string[]; contentBytes: number; }
export interface R2LogExportManifest { version: 2; exportId: string; timezone: "Asia/Ho_Chi_Minh"; generatedAt: string; query: NormalizedQuery; selectedRecords: number; exportableRecords: number; contentBytes: number; complete: boolean; failures: string[]; records: PublicR2LogRecord[]; chunks: R2LogExportChunk[]; }
export interface R2LogExportPlan { manifest: R2LogExportManifest; chunks: R2LogRecord[][]; }

function safeTimestamp(value: string, name: string): number { const timestamp = Date.parse(value); if (!Number.isFinite(timestamp)) throw new Error(`INVALID_${name}`); return timestamp; }
function canonicalQuery(query: R2LogQuery): NormalizedQuery {
  const from = safeTimestamp(query.from, "FROM"); const to = safeTimestamp(query.to, "TO");
  if (to < from || to - from > ROOT_LOG_LIMITS.maxDays * 86_400_000) throw new Error("QUERY_WINDOW_FORBIDDEN");
  const limit = query.limit ?? 200; if (!Number.isInteger(limit) || limit < 1 || limit > ROOT_LOG_LIMITS.maxRecords) throw new Error("QUERY_LIMIT_FORBIDDEN");
  const clean = (value?: string) => value && /^[A-Za-z0-9._:@-]{1,160}$/.test(value) ? value : undefined;
  for (const value of [query.deviceId, query.appVersion, query.sessionId, query.shift]) if (value && !clean(value)) throw new Error("QUERY_FILTER_INVALID");
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), sources: query.sources ?? [], deviceId: clean(query.deviceId) ?? "", appVersion: clean(query.appVersion) ?? "", severities: query.severities ?? [], sessionId: clean(query.sessionId) ?? "", shift: clean(query.shift) ?? "", cursor: query.cursor ?? "", limit };
}
function fingerprint(query: NormalizedQuery): string { return JSON.stringify(query); }
function publicRecord(record: R2LogRecord): PublicR2LogRecord { const { objectKey: _privateKey, ...value } = record; return value; }
async function sha256(body: Uint8Array): Promise<string> { const copy = new Uint8Array(body); const digest = await crypto.subtle.digest("SHA-256", copy.buffer); return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join(""); }
async function assertPayload(record: R2LogRecord, store: R2LogStore): Promise<Uint8Array> {
  if (!/^[a-f0-9]{64}$/i.test(record.contentSha256) || record.contentSizeBytes < 0 || record.contentSizeBytes > ROOT_LOG_LIMITS.maxChunkBytes) throw new Error("RECORD_METADATA_INVALID");
  const result = await store.read(record); const body = result?.decompressedBody;
  if (!body || body.byteLength !== record.contentSizeBytes) throw new Error("R2_OBJECT_UNAVAILABLE");
  if (record.contentSha256.toLowerCase() !== await sha256(body)) throw new Error("R2_OBJECT_INTEGRITY_FAILED"); return body;
}

export async function authorizeRootR2LogCapability(authority: R2LogCapabilityAuthority, token: string): Promise<R2LogCapability> {
  if (!token || token.length > 8_192) throw new Error("CAPABILITY_REQUIRED"); const capability = await authority.validate(token, "r2-logs:read");
  if (!capability || capability.role !== "ROOT" || !capability.capabilityId || capability.expiresAtMs <= Date.now() || capability.expiresAtMs > Date.now() + ROOT_LOG_LIMITS.maxCapabilityTtlMs) throw new Error("CAPABILITY_FORBIDDEN");
  return capability;
}

export async function listRootR2Logs(capability: R2LogCapability, store: R2LogStore, audit: R2LogAudit, query: R2LogQuery): Promise<{ records: PublicR2LogRecord[]; cursor?: string }> {
  const normalized = canonicalQuery(query); const page = await store.list(normalized); const records = page.records.slice(0, normalized.limit); const byteCount = records.reduce((sum, record) => sum + record.contentSizeBytes, 0);
  await audit.record({ exportId: crypto.randomUUID(), capabilityId: capability.capabilityId, actorId: capability.actorId, action: "LIST", queryFingerprint: fingerprint(normalized), recordCount: records.length, byteCount, createdAt: new Date().toISOString() });
  return { records: records.map(publicRecord), cursor: page.cursor };
}

export async function readRootR2Log(capability: R2LogCapability, store: R2LogStore, audit: R2LogAudit, record: R2LogRecord): Promise<Uint8Array> {
  const body = await assertPayload(record, store); await audit.record({ exportId: crypto.randomUUID(), capabilityId: capability.capabilityId, actorId: capability.actorId, action: "READ", queryFingerprint: record.id, recordCount: 1, byteCount: body.byteLength, createdAt: new Date().toISOString() }); return body;
}

// This prepares a manifest and bounded parts. It deliberately does not assemble a ZIP in Worker memory.
// An API adapter must stream each part to a temporary private object or a streaming ZIP writer, then expose
// only a revocable one-time download. An incomplete plan has no downloadable parts.
export async function prepareRootR2LogExport(capability: R2LogCapability, store: R2LogStore, audit: R2LogAudit, query: R2LogQuery): Promise<R2LogExportPlan> {
  const normalized = canonicalQuery({ ...query, limit: Math.min(query.limit ?? ROOT_LOG_LIMITS.maxRecords, ROOT_LOG_LIMITS.maxRecords) }); const page = await store.list(normalized); const records = page.records.slice(0, normalized.limit); const failures: string[] = []; const chunks: R2LogRecord[][] = []; let current: R2LogRecord[] = []; let currentBytes = 0; let total = 0;
  for (const record of records) { try { await assertPayload(record, store); } catch (error) { failures.push(`${record.id}:${error instanceof Error ? error.message : "VERIFY_FAILED"}`); continue; } if (total + record.contentSizeBytes > ROOT_LOG_LIMITS.maxExportBytes) { failures.push(`${record.id}:EXPORT_BYTE_LIMIT`); continue; } if (current.length && currentBytes + record.contentSizeBytes > ROOT_LOG_LIMITS.maxChunkBytes) { chunks.push(current); current = []; currentBytes = 0; } current.push(record); currentBytes += record.contentSizeBytes; total += record.contentSizeBytes; }
  if (current.length) chunks.push(current); const exportId = crypto.randomUUID(); const complete = failures.length === 0; const manifest: R2LogExportManifest = { version: 2, exportId, timezone: "Asia/Ho_Chi_Minh", generatedAt: new Date().toISOString(), query: normalized, selectedRecords: records.length, exportableRecords: complete ? records.length : 0, contentBytes: complete ? total : 0, complete, failures, records: records.map(publicRecord), chunks: complete ? chunks.map((chunk, index) => ({ index, recordIds: chunk.map((record) => record.id), contentBytes: chunk.reduce((sum, record) => sum + record.contentSizeBytes, 0) })) : [] };
  await audit.record({ exportId, capabilityId: capability.capabilityId, actorId: capability.actorId, action: complete ? "EXPORT" : "EXPORT_BLOCKED", queryFingerprint: fingerprint(normalized), recordCount: records.length, byteCount: total, createdAt: new Date().toISOString() }); return { manifest, chunks: complete ? chunks : [] };
}

// The API adapter calls this immediately before writing a part; it re-verifies to catch post-plan replacement.
export async function readRootR2LogExportChunk(plan: R2LogExportPlan, chunkIndex: number, store: R2LogStore): Promise<Array<{ id: string; body: Uint8Array }>> {
  if (!plan.manifest.complete || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= plan.chunks.length) throw new Error("EXPORT_CHUNK_FORBIDDEN");
  const result: Array<{ id: string; body: Uint8Array }> = []; for (const record of plan.chunks[chunkIndex]) result.push({ id: record.id, body: await assertPayload(record, store) }); return result;
}

export async function revokeRootR2LogExport(capability: R2LogCapability, authority: R2LogCapabilityAuthority, audit: R2LogAudit, exportId: string, reason: string): Promise<boolean> {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(exportId) || !reason.trim() || reason.length > 240) throw new Error("REVOKE_INPUT_INVALID"); const revoked = await audit.revokeExport(exportId, capability.actorId, reason.trim()); await authority.revoke(capability.capabilityId, capability.actorId, reason.trim()); await audit.record({ exportId, capabilityId: capability.capabilityId, actorId: capability.actorId, action: "REVOKE", queryFingerprint: "", recordCount: 0, byteCount: 0, createdAt: new Date().toISOString() }); return revoked;
}