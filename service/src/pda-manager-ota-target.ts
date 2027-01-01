const RELEASES_API = "https://api.github.com/repos/tamnv2/supra-pda-launcher/releases";
const DOWNLOAD_ROOT = "https://github.com/tamnv2/supra-pda-launcher/releases/download/";
const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const OFFICIAL_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_BACKOFF_BASE_MS = 15_000;
const DEFAULT_BACKOFF_MAX_MS = 5 * 60_000;
const MAX_PAGES = 10;
const MAX_RECEIPT_BYTES = 64 * 1024;
const MAX_CHECKSUM_BYTES = 4 * 1024;
const MAX_APK_BYTES = 128 * 1024 * 1024;
// Owner-accepted publication states for a launcher-rollout receipt.
// FIELD_PENDING_OWNER = Owner authorized publishing and accepts on real
// hardware afterwards (D173-E564); the receipt stays honest.
const ACCEPTED_FIELD_STATUSES: ReadonlySet<string> = new Set([
  "FIELD_PASS",
  "FIELD_PENDING",
  "FIELD_PENDING_OWNER",
]);

export interface OtaTargetMeta {
  status: "verified" | "unverified";
  version: string | null;
  version_code: number | null;
  release_tag: string | null;
  sha256: string | null;
  fetched_at: number;
  stale: boolean;
  error?: string;
}

export function parseStrictSemver3(raw: unknown): [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const body = trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.slice(1) : trimmed;
  const m = STRICT_SEMVER_RE.exec(body);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareStrictSemver3(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export function isLauncherVersionUpToDate(
  installed: unknown,
  targetVersion: string,
): "up_to_date" | "outdated" | "higher" {
  const target = parseStrictSemver3(targetVersion);
  if (!target) return "outdated";
  const cur = parseStrictSemver3(installed);
  if (!cur) return "outdated";
  const cmp = compareStrictSemver3(cur, target);
  if (cmp === 0) return "up_to_date";
  return cmp > 0 ? "higher" : "outdated";
}

export function parseOtaTargetHeader(raw: string | null): OtaTargetMeta | undefined {
  if (!raw || raw.length > 1024) return undefined;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
    const status = obj.status === "verified" ? "verified" : obj.status === "unverified" ? "unverified" : null;
    if (!status) return undefined;
    const version = typeof obj.version === "string" && parseStrictSemver3(obj.version) ? obj.version : null;
    if (status === "verified" && !version) return undefined;
    const versionCode = typeof obj.version_code === "number" && Number.isInteger(obj.version_code) ? obj.version_code : null;
    const releaseTag = typeof obj.release_tag === "string" && OFFICIAL_TAG_RE.test(obj.release_tag) ? obj.release_tag : null;
    const sha256 = typeof obj.sha256 === "string" && SHA256_RE.test(obj.sha256) ? obj.sha256 : null;
    const fetchedAt = typeof obj.fetched_at === "number" && Number.isFinite(obj.fetched_at) ? obj.fetched_at : Date.now();
    const stale = obj.stale === true;
    const error = typeof obj.error === "string" ? obj.error.slice(0, 160) : undefined;
    return { status, version, version_code: versionCode, release_tag: releaseTag, sha256, fetched_at: fetchedAt, stale, ...(error ? { error } : {}) };
  } catch {
    return undefined;
  }
}

interface ReleaseAsset {
  name?: unknown;
  size?: unknown;
  state?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

interface ReleaseItem {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

function findUniqueAsset(release: ReleaseItem, tag: string, name: string): ReleaseAsset | null {
  if (!Array.isArray(release.assets)) return null;
  const expectedUrl = `${DOWNLOAD_ROOT}${tag}/${name}`;
  let match: ReleaseAsset | null = null;
  for (const item of release.assets) {
    if (!item || typeof item !== "object") continue;
    const a = item as ReleaseAsset;
    if (a.name === name && a.browser_download_url === expectedUrl && a.state === "uploaded") {
      if (match) return null; // duplicate asset name
      match = a;
    }
  }
  return match;
}

async function fetchLimitedText(
  fetchImpl: typeof fetch,
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": "SUPRA-Inventory-OTA-Meta/1.0" },
    redirect: "follow",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const text = await res.text();
  if (text.length > maxBytes) throw new Error("RESPONSE_TOO_LARGE");
  return text;
}

export function reconcileVerifiedOtaTarget(
  prev: OtaTargetMeta | null | undefined,
  incoming: OtaTargetMeta,
): { ok: true; target: OtaTargetMeta } | { ok: false; error: string } {
  if (!prev || prev.status !== "verified" || !prev.version) {
    return { ok: true, target: incoming };
  }
  const prevSemver = parseStrictSemver3(prev.version);
  const nextSemver = parseStrictSemver3(incoming.version);
  if (!prevSemver || !nextSemver) {
    return { ok: false, error: "OTA_TARGET_INVALID_SEMVER" };
  }
  const cmp = compareStrictSemver3(nextSemver, prevSemver);
  if (cmp < 0) {
    return { ok: false, error: `OTA_TARGET_VERSION_REGRESSION:${incoming.version}<${prev.version}` };
  }
  if (cmp === 0 && prev.sha256 && incoming.sha256 && prev.sha256 !== incoming.sha256) {
    return { ok: false, error: `OTA_TARGET_HASH_CONFLICT:${incoming.version}` };
  }
  if (cmp === 0 && incoming.fetched_at < prev.fetched_at) {
    return { ok: false, error: "OTA_TARGET_STALE_RESPONSE" };
  }
  return { ok: true, target: incoming };
}

async function fetchLatestOfficialLauncher(
  fetchImpl: typeof fetch,
  nowMs: number,
  maxPages: number,
  signal?: AbortSignal,
): Promise<OtaTargetMeta> {
  // Phase 1: Identify the single highest official Launcher release across all pages.
  // Never drop a matching official Launcher release due to asset issues, and never
  // fall back to an older release if the highest one fails verification.
  const seenTags = new Set<string>();
  let highest: {
    semver: [number, number, number];
    version: string;
    code: number;
    tag: string;
    release: ReleaseItem;
  } | null = null;

  let truncated = false;
  for (let page = 1; page <= maxPages; page++) {
    const raw = await fetchLimitedText(fetchImpl, `${RELEASES_API}?per_page=100&page=${page}`, 8 * 1024 * 1024, signal);
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("INVALID_RELEASES_LIST");
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const r = item as ReleaseItem;
      if (r.draft !== false || r.prerelease !== false) continue;
      if (typeof r.tag_name !== "string") continue;
      const m = OFFICIAL_TAG_RE.exec(r.tag_name);
      if (!m) continue;
      const semver: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (semver[1] > 99 || semver[2] > 99) continue;
      const code = semver[0] * 10000 + semver[1] * 100 + semver[2];
      if (code <= 0 || code > 2147483647) continue;
      const tag = r.tag_name;
      if (seenTags.has(tag)) throw new Error(`DUPLICATE_OFFICIAL_RELEASE_TAG:${tag}`);
      seenTags.add(tag);
      if (!highest || compareStrictSemver3(semver, highest.semver) > 0) {
        highest = { semver, version: tag.slice(1), code, tag, release: r };
      }
    }
    if (parsed.length < 100) {
      truncated = false;
      break;
    }
    truncated = true;
  }

  if (truncated) throw new Error("RELEASES_PAGINATION_INCOMPLETE");
  if (!highest) throw new Error("NO_OFFICIAL_LAUNCHER_RELEASE");

  // Phase 2: Strictly verify metadata of ONLY the highest official Launcher release.
  const apkName = `SUPRA-PDA-Launcher-${highest.tag}.apk`;
  const apkAsset = findUniqueAsset(highest.release, highest.tag, apkName);
  const checksumAsset = findUniqueAsset(highest.release, highest.tag, `${apkName}.sha256`);
  const receiptAsset = findUniqueAsset(highest.release, highest.tag, "launcher-rollout-receipt.json");
  if (!apkAsset || !checksumAsset || !receiptAsset) {
    throw new Error(`HIGHEST_RELEASE_ASSETS_INVALID:${highest.tag}`);
  }
  const size = Number(apkAsset.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_APK_BYTES) {
    throw new Error(`HIGHEST_RELEASE_APK_SIZE_INVALID:${highest.tag}`);
  }

  const receiptRaw = await fetchLimitedText(
    fetchImpl,
    `${DOWNLOAD_ROOT}${highest.tag}/launcher-rollout-receipt.json`,
    MAX_RECEIPT_BYTES,
    signal,
  );
  const receipt = JSON.parse(receiptRaw) as Record<string, unknown>;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error(`HIGHEST_RELEASE_RECEIPT_INVALID:${highest.tag}`);
  }
  if (receipt.schema !== "supra.launcher.owner_receipt.v1") throw new Error("RECEIPT_SCHEMA_MISMATCH");
  if (receipt.approved_by !== "tamnv2") throw new Error("RECEIPT_APPROVER_MISMATCH");
  if (receipt.version !== highest.version) throw new Error("RECEIPT_VERSION_MISMATCH");
  if (receipt.version_code !== highest.code) throw new Error("RECEIPT_VERSION_CODE_MISMATCH");
  const fieldStatus = String(receipt.field_status || "");
  if (!ACCEPTED_FIELD_STATUSES.has(fieldStatus)) {
    throw new Error("RECEIPT_FIELD_STATUS_INVALID");
  }
  const hash = typeof receipt.sha256 === "string" ? receipt.sha256.trim().toLowerCase() : "";
  if (!SHA256_RE.test(hash)) throw new Error("RECEIPT_SHA256_INVALID");
  if (typeof apkAsset.digest === "string" && apkAsset.digest !== `sha256:${hash}`) {
    throw new Error("APK_DIGEST_MISMATCH");
  }

  const checksumRaw = await fetchLimitedText(
    fetchImpl,
    `${DOWNLOAD_ROOT}${highest.tag}/${apkName}.sha256`,
    MAX_CHECKSUM_BYTES,
    signal,
  );
  const parts = checksumRaw.trim().split(/\s+/);
  if (parts.length !== 2) throw new Error("CHECKSUM_FORMAT_INVALID");
  const rawPath = parts[1].replace(/^\*/, "");
  if (parts[0].toLowerCase() !== hash || (rawPath !== apkName && rawPath !== `dist/${apkName}`)) {
    throw new Error("CHECKSUM_CONTENT_MISMATCH");
  }

  return {
    status: "verified",
    version: highest.version,
    version_code: highest.code,
    release_tag: highest.tag,
    sha256: hash,
    fetched_at: nowMs,
    stale: false,
  };
}

// Pure data-only isolate cache. Never store I/O-bound Promises across Cloudflare
// Workers requests: awaiting another request's fetch Promise throws
// "Cannot perform I/O on behalf of a different request" and an unawaited timeout
// leaves a cross-request Promise permanently wedged on the isolate.
let lastVerified: OtaTargetMeta | null = null;
let lastAttemptAt = 0;
let consecutiveFailures = 0;
let nextRetryAt = 0;
let lastError = "";
let refreshLeaseUntil = 0;

export function resetOfficialLauncherOtaCacheForTests(): void {
  lastVerified = null;
  lastAttemptAt = 0;
  consecutiveFailures = 0;
  nextRetryAt = 0;
  lastError = "";
  refreshLeaseUntil = 0;
}

export interface ResolveOtaTargetOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  forceRefresh?: boolean;
  ttlMs?: number;
  maxPages?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  signal?: AbortSignal;
  leaseMs?: number;
}

function sanitizeOtaError(raw: string): string {
  const ascii = raw.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim();
  return (ascii || "OTA_META_ERROR").slice(0, 160);
}

function recordOtaFailure(
  nowMs: number,
  message: string,
  backoffBaseMs: number,
  backoffMaxMs: number,
): string {
  const clean = sanitizeOtaError(message);
  consecutiveFailures = Math.min(consecutiveFailures + 1, 10);
  const delay = Math.min(backoffMaxMs, backoffBaseMs * (2 ** (consecutiveFailures - 1)));
  nextRetryAt = nowMs + delay;
  lastError = clean;
  return clean;
}

function staleOrUnverified(nowMs: number, error: string): OtaTargetMeta {
  const err = sanitizeOtaError(error);
  if (lastVerified) {
    return { ...lastVerified, stale: true, error: err };
  }
  return {
    status: "unverified",
    version: null,
    version_code: null,
    release_tag: null,
    sha256: null,
    fetched_at: nowMs,
    stale: true,
    error: err,
  };
}

export async function resolveOfficialLauncherOtaTarget(
  options?: ResolveOtaTargetOptions,
): Promise<OtaTargetMeta> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const nowFn = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  const maxPages = options?.maxPages ?? MAX_PAGES;
  const backoffBaseMs = options?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = options?.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const leaseMs = Math.max(1000, Math.min(options?.leaseMs ?? 5000, 15_000));
  const nowMs = nowFn();

  if (!options?.forceRefresh && lastVerified && consecutiveFailures === 0 && nowMs - lastAttemptAt < ttlMs) {
    return { ...lastVerified, stale: false };
  }

  if (!options?.forceRefresh && nextRetryAt > nowMs) {
    return staleOrUnverified(nowMs, lastError || "OTA_META_BACKOFF");
  }

  if (!options?.forceRefresh && refreshLeaseUntil > nowMs) {
    return staleOrUnverified(nowMs, "OTA_META_REFRESH_IN_PROGRESS");
  }

  const leaseToken = nowMs + leaseMs;
  refreshLeaseUntil = leaseToken;
  try {
    const fresh = await fetchLatestOfficialLauncher(fetchImpl, nowFn(), maxPages, options?.signal);
    const check = reconcileVerifiedOtaTarget(lastVerified, fresh);
    if (!check.ok) {
      throw new Error(check.error);
    }
    lastVerified = check.target;
    lastAttemptAt = check.target.fetched_at;
    consecutiveFailures = 0;
    nextRetryAt = 0;
    lastError = "";
    return check.target;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const clean = recordOtaFailure(nowFn(), rawMsg, backoffBaseMs, backoffMaxMs);
    return staleOrUnverified(nowFn(), clean);
  } finally {
    if (refreshLeaseUntil === leaseToken) {
      refreshLeaseUntil = 0;
    }
  }
}

export async function resolveOfficialLauncherOtaTargetWithTimeout(
  timeoutMs = 2500,
  options?: ResolveOtaTargetOptions,
): Promise<OtaTargetMeta> {
  const nowFn = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
  const backoffBaseMs = options?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = options?.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  try {
    const nowMs = nowFn();
    if (!options?.forceRefresh && lastVerified && consecutiveFailures === 0 && nowMs - lastAttemptAt < ttlMs) {
      return { ...lastVerified, stale: false };
    }
    if (!options?.forceRefresh && nextRetryAt > nowMs) {
      return staleOrUnverified(nowMs, lastError || "OTA_META_BACKOFF");
    }
    if (!options?.forceRefresh && refreshLeaseUntil > nowMs) {
      return staleOrUnverified(nowMs, "OTA_META_REFRESH_IN_PROGRESS");
    }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
    if (options?.signal && controller) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    const fetchPromise = resolveOfficialLauncherOtaTarget({
      ...options,
      signal: controller?.signal ?? options?.signal,
      leaseMs: Math.max(timeoutMs + 500, 3000),
    });
    // Prevent unhandled rejections if a mock fetch ignores AbortSignal after timeout.
    fetchPromise.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const timeoutPromise = new Promise<OtaTargetMeta>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller?.abort();
          refreshLeaseUntil = 0;
          const clean = recordOtaFailure(nowFn(), "OTA_META_REFRESH_TIMEOUT", backoffBaseMs, backoffMaxMs);
          resolve(staleOrUnverified(nowFn(), clean));
        }, timeoutMs);
      });
      const result = await Promise.race([fetchPromise, timeoutPromise]);
      return timedOut ? staleOrUnverified(nowFn(), "OTA_META_REFRESH_TIMEOUT") : result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const clean = recordOtaFailure(nowFn(), rawMsg, backoffBaseMs, backoffMaxMs);
    return staleOrUnverified(nowFn(), clean);
  }
}
