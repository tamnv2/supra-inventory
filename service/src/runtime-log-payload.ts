/**
 * Client-sealed runtime log payload hash contract.
 *
 * A v2 client seals its own payload before upload and sends `content_sha256`
 * over that sealed text. The six sources do not produce the same JSON text for
 * the same value:
 *   - Báo hàng Android hashes `payload.toString()` of an org.json JSONObject,
 *     which escapes inside strings differently from JavaScript (that is where
 *     `tăng ca\/bật sớm` and `tăng ca/bật sớm` diverge).
 *   - Web hashes `JSON.stringify(payload)`.
 *   - Manager hashes serde_json compact output and the Agent hashes the raw
 *     log text it sealed, so neither one is a re-serialisation of a request
 *     envelope at all.
 *
 * Re-serialising the parsed object on the server therefore cannot reproduce
 * the bytes a client hashed, which is exactly what made POST /api/logs/upload
 * fail with RUNTIME_LOG_CONTENT_HASH_MISMATCH for a valid Báo hàng vc129
 * upload. The sealed bytes are still present in the request: the `payload`
 * member is embedded verbatim. This module locates that member with a
 * position-aware scan of the body text already received (never a regex, never
 * a second stream read) and verifies the declared digest against the bytes
 * that actually arrived.
 *
 * Only two representations are accepted, both derived from this one request:
 * the payload member exactly as received, and the parsed value canonicalised
 * with JSON.stringify (the Web/server-sealed form). Anything else stays a
 * mismatch and fails closed before any durable write.
 */

export type SealedPayloadVerdict = "RAW_MEMBER" | "CANONICAL_JSON" | "MISMATCH" | "AMBIGUOUS" | "MEMBER_MISSING";

/** Bounded so a hostile body can never drive an unbounded scan. */
export const MAX_SEALED_PAYLOAD_SCAN_CHARS = 8_000_000;

/** Bounded so one upload can never buffer an unbounded request body. */
export const MAX_LOG_UPLOAD_BODY_CHARS = 8_000_000;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type MemberSpan = { key: string; start: number; end: number };

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && isWhitespace(text.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

/** Returns the index just past the closing quote, or -1 when unterminated. */
function scanString(text: string, index: number): number {
  let cursor = index + 1;
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (code === BACKSLASH) { cursor += 2; continue; }
    if (code === QUOTE) return cursor + 1;
    cursor += 1;
  }
  return -1;
}

/** Returns the index just past this value, or -1 when the text is truncated. */
function skipValue(text: string, index: number, limit: number): number {
  const first = text.charCodeAt(index);
  if (first === QUOTE) return scanString(text, index);
  if (first === OPEN_OBJECT || first === OPEN_ARRAY) {
    let depth = 0;
    let cursor = index;
    while (cursor < limit) {
      const code = text.charCodeAt(cursor);
      if (code === QUOTE) {
        cursor = scanString(text, cursor);
        if (cursor < 0) return -1;
        continue;
      }
      if (code === OPEN_OBJECT || code === OPEN_ARRAY) depth += 1;
      else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
      cursor += 1;
    }
    return -1;
  }
  // number / true / false / null ends at the next structural delimiter.
  let cursor = index;
  while (cursor < limit) {
    const code = text.charCodeAt(cursor);
    if (code === COMMA || code === CLOSE_OBJECT || code === CLOSE_ARRAY || isWhitespace(code)) return cursor;
    cursor += 1;
  }
  return -1;
}

/**
 * Exact source offsets of every member of the single top-level JSON object.
 * A trailing or malformed body yields the members found so far, and the caller
 * then fails closed because the expected member cannot be proven unique.
 */
export function scanTopLevelJsonMembers(text: string): MemberSpan[] {
  const limit = Math.min(text.length, MAX_SEALED_PAYLOAD_SCAN_CHARS);
  const spans: MemberSpan[] = [];
  let cursor = skipWhitespace(text, 0);
  if (cursor >= limit || text.charCodeAt(cursor) !== OPEN_OBJECT) return spans;
  cursor = skipWhitespace(text, cursor + 1);
  if (cursor >= limit || text.charCodeAt(cursor) === CLOSE_OBJECT) return spans;
  while (cursor < limit) {
    if (text.charCodeAt(cursor) !== QUOTE) return spans;
    const keyStart = cursor;
    cursor = scanString(text, cursor);
    if (cursor < 0) return spans;
    const key = JSON.parse(text.slice(keyStart, cursor)) as string;
    cursor = skipWhitespace(text, cursor);
    if (cursor >= limit || text.charCodeAt(cursor) !== COLON) return spans;
    cursor = skipWhitespace(text, cursor + 1);
    const valueStart = cursor;
    const valueEnd = skipValue(text, cursor, limit);
    if (valueEnd < 0) return spans;
    spans.push({ key, start: valueStart, end: valueEnd });
    cursor = skipWhitespace(text, valueEnd);
    if (cursor < limit && text.charCodeAt(cursor) === COMMA) {
      cursor = skipWhitespace(text, cursor + 1);
      continue;
    }
    break;
  }
  return spans;
}

/**
 * The exact payload member text as received. `count` is the number of top-level
 * members carrying that name: anything other than exactly one is ambiguous and
 * must never be resolved by guessing which duplicate the client sealed.
 */
export function rawJsonMemberText(text: string, memberName: string): { raw: string | null; count: number } {
  const matches = scanTopLevelJsonMembers(text).filter((span) => span.key === memberName);
  if (matches.length !== 1) return { raw: null, count: matches.length };
  return { raw: text.slice(matches[0].start, matches[0].end), count: 1 };
}

/**
 * Read an upload body exactly once and keep the received text alongside the
 * parsed object, because a client-sealed digest is only reproducible from those
 * bytes. A body that is not a JSON object yields an empty body and no raw text,
 * which keeps the existing unauthenticated/invalid-request responses unchanged.
 */
export async function readBoundedJsonBody(
  request: Request,
  maxChars = MAX_LOG_UPLOAD_BODY_CHARS,
): Promise<{ body: Record<string, unknown>; rawBodyText: string | null; tooLarge: boolean }> {
  const declaredLength = Number(request.headers.get("content-length") || "");
  if (Number.isFinite(declaredLength) && declaredLength > maxChars) {
    return { body: {}, rawBodyText: null, tooLarge: true };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { body: {}, rawBodyText: null, tooLarge: false };
  }
  if (text.length > maxChars) return { body: {}, rawBodyText: null, tooLarge: true };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { body: parsed as Record<string, unknown>, rawBodyText: text, tooLarge: false };
    }
  } catch { /* invalid JSON stays an empty body, as before */ }
  return { body: {}, rawBodyText: null, tooLarge: false };
}

/**
 * Verify a client-declared payload digest against the request that carried it.
 * Verification never trusts a request flag: both accepted representations are
 * recomputed here from the received bytes and the parsed value. When the raw
 * body is unavailable (server-sealed payloads such as the Worker checkpoint)
 * only the canonical form can be checked, which is what the sealing code used.
 */
export async function verifySealedPayloadHash(
  rawBodyText: string | null,
  parsedPayload: unknown,
  declaredSha256: string,
): Promise<SealedPayloadVerdict> {
  const declared = String(declaredSha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(declared)) return "MISMATCH";
  if (rawBodyText) {
    const member = rawJsonMemberText(rawBodyText, "payload");
    if (member.count > 1) return "AMBIGUOUS";
    if (member.raw !== null) {
      // The scanned span must be the same value that will be archived, so a
      // second parse of it has to reproduce the parsed payload exactly.
      let sameValue = false;
      try { sameValue = JSON.stringify(JSON.parse(member.raw)) === JSON.stringify(parsedPayload); } catch { sameValue = false; }
      if (!sameValue) return "AMBIGUOUS";
      if (await sha256Hex(member.raw) === declared) return "RAW_MEMBER";
    }
  } else if (parsedPayload === undefined) {
    return "MEMBER_MISSING";
  }
  if (await sha256Hex(JSON.stringify(parsedPayload ?? null)) === declared) return "CANONICAL_JSON";
  return "MISMATCH";
}
