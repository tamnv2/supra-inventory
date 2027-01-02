import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) { if (specifier.startsWith("./") && !specifier.endsWith(".ts") && !specifier.endsWith(".mjs") && !specifier.endsWith(".js")) return nextResolve(`${specifier}.ts`, context); return nextResolve(specifier, context); } });
const { authorizeRootR2LogCapability, listRootR2Logs, prepareRootR2LogExport, readRootR2LogExportChunk, revokeRootR2LogExport } = await import("../service/src/r2-log-readonly.ts");
const bytes = new TextEncoder().encode("safe log text");
const digest = await crypto.subtle.digest("SHA-256", bytes);
const record = { id: "log-1", source: "WEB", receivedAt: "2027-01-01T00:00:00.000Z", severity: "ERROR", contentSizeBytes: bytes.byteLength, contentSha256: [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join(""), objectKey: "private/key" };
function fixture() { const entries = []; const capability = { actorId: "root", role: "ROOT", capabilityId: "cap-12345678", expiresAtMs: Date.now() + 60_000 }; return { entries, capability, authority: { validate: async () => capability, revoke: async () => true }, store: { list: async () => ({ records: [record] }), read: async (candidate) => candidate.objectKey === record.objectKey ? { decompressedBody: bytes } : null }, audit: { record: async (entry) => entries.push(entry), revokeExport: async () => true } }; }
test("ROOT export creates bounded chunks and manifest without R2 key disclosure", async () => { const { store, audit, entries, capability } = fixture(); const result = await prepareRootR2LogExport(capability, store, audit, { from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z" }); assert.equal(result.manifest.complete, true); assert.equal(result.manifest.records[0].objectKey, undefined); assert.equal((await readRootR2LogExportChunk(result, 0, store))[0].body.byteLength, bytes.byteLength); assert.equal(entries[0].action, "EXPORT"); });
test("non-root capability and unbounded query are rejected", async () => { const { store, audit, capability, authority } = fixture(); await assert.rejects(() => authorizeRootR2LogCapability({ ...authority, validate: async () => ({ ...capability, role: "ADMIN" }) }, "short-capability"), /CAPABILITY_FORBIDDEN/); await assert.rejects(() => listRootR2Logs(capability, store, audit, { from: "2027-01-01T00:00:00Z", to: "2027-03-03T00:00:00Z" }), /QUERY_WINDOW_FORBIDDEN/); });
test("expired or too-long capability is rejected before storage access", async () => { const { capability, authority } = fixture(); await assert.rejects(() => authorizeRootR2LogCapability({ ...authority, validate: async () => ({ ...capability, expiresAtMs: Date.now() - 1 }) }, "short-capability"), /CAPABILITY_FORBIDDEN/); await assert.rejects(() => authorizeRootR2LogCapability(authority, "x".repeat(8193)), /CAPABILITY_REQUIRED/); });
test("revoke validates input and audits successful revocation", async () => { const { audit, entries, capability, authority } = fixture(); assert.equal(await revokeRootR2LogExport(capability, authority, audit, "12345678-abcd", "operator request"), true); assert.equal(entries[0].action, "REVOKE"); });
test("missing or altered payload blocks every chunk instead of silently skipping it", async () => { const { audit, capability } = fixture(); const store = { list: async () => ({ records: [record] }), read: async () => ({ decompressedBody: new TextEncoder().encode("altered") }) }; const result = await prepareRootR2LogExport(capability, store, audit, { from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z" }); assert.equal(result.manifest.complete, false); assert.match(result.manifest.failures[0], /R2_OBJECT_/); assert.deepEqual(result.chunks, []); });
test("large export splits records into bounded chunks rather than a RAM ZIP", async () => { const { audit, capability } = fixture(); const body = new Uint8Array(1_100_000).fill(7); const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))].map((value) => value.toString(16).padStart(2, "0")).join(""); const records = [1, 2].map((id) => ({ ...record, id: `large-${id}`, contentSizeBytes: body.byteLength, contentSha256: hash, objectKey: `private/${id}` })); const store = { list: async () => ({ records }), read: async () => ({ decompressedBody: body }) }; const result = await prepareRootR2LogExport(capability, store, audit, { from: "2027-01-01T00:00:00Z", to: "2027-01-02T00:00:00Z" }); assert.equal(result.manifest.complete, true); assert.equal(result.chunks.length, 2); assert.ok(result.manifest.chunks.every((chunk) => chunk.contentBytes <= 2 * 1024 * 1024)); });

test("CLI calls functional bounded Worker routes for both the ROOT and AI scopes", () => {
  const cli = readFileSync(new URL("../tools/r2-log-readonly.ps1", import.meta.url), "utf8");
  assert.doesNotMatch(cli, /R2_ROOT_API_UNAVAILABLE|\[switch\]\$Preview/);
  // Both scopes are addressable, and the export still happens through the bounded
  // plan + chunk + revoke sequence instead of one unbounded download.
  assert.match(cli, /\$scope = "\$root\/api\/root\/r2-logs"/);
  assert.match(cli, /\$scope = "\$root\/api\/ai\/r2-logs"/);
  assert.match(cli, /Invoke-RestMethod -Method Post -Uri "\$scope\/export"/);
  assert.match(cli, /chunk-\$index\.json/);
  assert.match(cli, /\$scope\/export\/\$\(\$plan\.export_id\)\/chunk\/\$index/);
  assert.match(cli, /\$scope\/export\/\$\(\[uri\]::EscapeDataString\(\$ExportId\)\)\/revoke/);
  // The AI key is never a command-line parameter: only the environment variable or
  // a secure prompt may supply it, and it travels in its own header.
  assert.doesNotMatch(cli, /\[string\]\$AiToken\b/);
  assert.match(cli, /X-Supra-Ai-Log-Token/);
  assert.match(cli, /SUPRA_AI_LOG_TOKEN/);
  assert.match(cli, /Read-Host -AsSecureString/);
  assert.match(cli, /\[string\]\$Severity/);
  assert.match(cli, /\[string\]\$DeviceAlias/);
  assert.match(cli, /\[string\]\$AppVersion/);
  assert.match(cli, /\[string\]\$Shift/);
  assert.match(cli, /device_alias=/);
  assert.match(cli, /app_version=/);
  assert.match(cli, /shift_code=/);
  // C3 + GD2: full paging uses the real cursor + snapshot as_of contract,
  // stops on budget or a repeated cursor, and never parses or rewrites the AI key into a URL/argv.
  assert.match(cli, /\[string\]\$AsOf/);
  assert.match(cli, /\[string\]\$Cursor/);
  assert.match(cli, /\[switch\]\$AllPages/);
  assert.match(cli, /\[int\]\$MaxPages = 5000/);
  assert.match(cli, /function Get-JournalBoundsUri/);
  assert.match(cli, /function Get-JournalListAllPages/);
  assert.match(cli, /Get-JournalListUri/);
  assert.match(cli, /already seen; stopping instead of looping forever/);
  assert.match(cli, /AI_GRANT_BUDGET_EXHAUSTED/);
  assert.match(cli, /budget_exhausted/);
  // A partial export is never reported as a complete success; both ROOT and AI
  // bounded exports can resume via -Cursor.
  assert.match(cli, /Export is incomplete \(complete=false\)/);
  assert.match(cli, /rerun with -Cursor/);
  assert.match(cli, /if \(\$AsOf\) \{ \$payload\.as_of = \$AsOf \}/);
  // Windows PowerShell 5.1 compatibility: utf8NoBOM is not a valid encoding name.
  assert.doesNotMatch(cli, /utf8NoBOM/);
  assert.match(cli, /UTF8Encoding\(\$false\)/);
  assert.match(cli, /GetUnresolvedProviderPathFromPSPath/);
});
