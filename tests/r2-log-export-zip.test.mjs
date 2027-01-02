import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createZip, encodeJson, crc32, sha256HexText } from "../web/src/zip-export.ts";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function unzipStored(archive) {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let end = archive.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  assert.ok(end >= 0, "EOCD present");
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryOffset = view.getUint32(end + 16, true);
  assert.equal(directoryOffset + directorySize, end);
  const files = new Map();
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressed = view.getUint32(cursor + 20, true);
    const uncompressed = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = new TextDecoder().decode(archive.subarray(cursor + 46, cursor + 46 + nameLength));
    assert.equal(view.getUint32(localOffset, true), 0x04034b50);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = archive.slice(dataStart, dataStart + compressed);
    assert.equal(method, 0);
    assert.equal(compressed, uncompressed);
    assert.equal(crc32(data), expectedCrc);
    files.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(cursor, end);
  return files;
}

test("ROOT R2 ZIP export is wired through server pagination, filters, hash checks and warnings", () => {
  const worker = read("service/src/index.ts");
  const core = read("service/src/runtime-logs-core.ts");
  const api = read("web/src/api.ts");
  const app = read("web/src/operational-app.ts");
  assert.match(core, /severity && !VALID_SEVERITY\.has\(severity\)/);
  assert.match(core, /\(\?='' OR severity=\?\)/);
  assert.match(core, /device_alias,app_version,shift_code/);
  assert.match(core, /COALESCE\(device_alias,'UNKNOWN'\)=\?/);
  assert.match(core, /COALESCE\(app_version,'UNKNOWN'\)=\?/);
  assert.match(core, /COALESCE\(shift_code,'UNKNOWN'\)=\?/);
  assert.match(worker, /for \(let pageNo = 0; records\.length < ROOT_LOG_LIMITS\.maxRecords; pageNo \+= 1\)/);
  assert.match(worker, /params\.set\("severity", severity\)/);
  assert.match(worker, /params\.set\("device_alias", deviceAlias\)/);
  assert.match(worker, /params\.set\("app_version", appVersion\)/);
  assert.match(worker, /params\.set\("shift_code", shiftCode\)/);
  assert.match(worker, /complete: nextCursor === null, next_cursor: nextCursor/);
  assert.match(worker, /r2LogKeysetCursor/);
  assert.match(worker, /EXPORT_RECORD_LIMIT/);
  assert.match(api, /export async function createRootR2LogExport/);
  assert.match(api, /export async function getRootR2LogExportChunk/);
  assert.match(api, /export async function revokeRootR2LogExport/);
  assert.match(api, /params\.set\("device_alias", deviceAlias\)/);
  assert.match(api, /device_alias\?: string/);
  assert.match(api, /export interface RootR2LogRecord \{[\s\S]*?\bid: string;[\s\S]*?\bname: string;/);
  assert.match(app, /metadata\.get\(item\.id\)/);
  assert.doesNotMatch(app, /item\.log_id/);
  for (const marker of [
    "id=\"export-journal-logs\"",
    "createZip([",
    "manifest.json",
    "summary.json",
    "sha256HexText(item.body)",
    "sha256HexBytes(manifestFile)",
    "revokeRootR2LogExport(exportId",
    "journalWindows(query.from, query.to)",
    "const frozen = await freezeJournalView(exportView)",
    "const query = frozen.query",
    "rootR2SeverityFilter",
    "as_of: query.asOf",
    "effective_time_rule: \"GENERATED_AT_FALLBACK_RECEIVED_AT_VN\"",
    "Dùng ngày nhận do thiếu thời gian tạo hợp lệ",
    "THIẾU:",
    "Sai số lượng hoặc dung lượng log so với manifest",
    "downloadZipBytes(zip",
    "warnings: exportWarnings",
    "timezone: \"Asia/Ho_Chi_Minh\"",
    "manifest_sha256: manifestSha256",
  ]) {
    assert.ok(app.includes(marker), `missing UI export contract: ${marker}`);
  }
  // GD2 Owner decision: device/app_version/shift inputs and labels removed from Web UI (API/CLI retain compatibility).
  for (const removed of ["journal-device-filter", "journal-app-version-filter", "journal-shift-filter"]) {
    assert.equal(app.includes(removed), false, `removed Web UI filter must stay absent: ${removed}`);
  }
});

test("ROOT R2 ZIP writer emits a valid stored archive with CRC32 and manifest/summary content", async () => {
  const files = [
    { name: "manifest.json", data: encodeJson({ version: 2, export_id: "test-export", complete: true }) },
    { name: "summary.json", data: encodeJson({ exported_records: 1, by_source: { WEB: 1 } }) },
    { name: "chunk-0.json", data: encodeJson({ chunk_index: 0, records: [{ body: "{\"message\":\"xin chào\"}" }] }) },
  ];
  const zip = createZip(files);
  const unpacked = unzipStored(zip);
  assert.deepEqual([...unpacked.keys()], ["manifest.json", "summary.json", "chunk-0.json"]);
  for (const file of files) assert.deepEqual(unpacked.get(file.name), file.data);
  const first = JSON.parse(new TextDecoder().decode(unpacked.get("chunk-0.json")));
  assert.equal(first.records[0].body, "{\"message\":\"xin chào\"}");
  assert.equal(await sha256HexText("xin chào"), "8aaecd06d85c7f743d3545e7b865f3053c647591f95919c1c0b003046d4757aa");
});
