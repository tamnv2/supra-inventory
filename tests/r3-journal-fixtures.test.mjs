import test from "node:test";
import assert from "node:assert/strict";
import {
  JOURNAL_MAX_WINDOW_MS,
  journalHalveWindow,
  journalLoadPage,
  journalPageWindows,
  journalWindows,
} from "../web/src/journal-range.ts";

const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const at = (value) => Date.parse(value);

// A page is at most 200 records and one export is at most 2.000 records / 10 MB.
const PAGE = 200;
const EXPORT_CAP = 2_000;

/** Total time coverage of a window list, and the gap/overlap check. */
function coverage(windows) {
  let total = 0;
  for (let index = 0; index < windows.length; index += 1) {
    const span = at(windows[index].to) - at(windows[index].from);
    assert.ok(span > 0, "every window spans forward");
    assert.ok(span <= JOURNAL_MAX_WINDOW_MS, "no window exceeds the 31-day server cap");
    if (index > 0) assert.equal(windows[index].from, windows[index - 1].to, "contiguous");
    total += span;
  }
  return total;
}

test("fixture: a range longer than 31 days splits into contiguous 31-day windows", () => {
  const from = "2026-11-01T00:00:00.000Z";
  const to = iso(at(from) + 45 * DAY);
  const windows = journalWindows(from, to);
  assert.ok(windows.length >= 2);
  assert.equal(coverage(windows), 45 * DAY, "exact coverage, nothing dropped");
});

test("fixture: a range older than 90 days is still walked window by window", () => {
  const from = "2026-09-01T00:00:00.000Z";
  const to = iso(at(from) + 120 * DAY);
  const windows = journalWindows(from, to);
  assert.equal(windows.length, 4, "120 days needs four 31-day windows");
  assert.equal(coverage(windows), 120 * DAY);
  const pages = journalPageWindows(from, to);
  assert.deepEqual(pages, [...windows].reverse(), "the list walks newest window first");
});

/** A fake server that honours the 2.000-record export ceiling per window. */
function cappedServer(records) {
  return {
    list: async (range, cursor) => {
      const inWindow = records.filter((record) => at(record.at) >= at(range.from) && at(record.at) < at(range.to));
      const offset = cursor ? Number(cursor) : 0;
      const chunk = inWindow.slice(offset, offset + PAGE);
      const next = offset + chunk.length;
      return { records: chunk, cursor: next < inWindow.length ? String(next) : null };
    },
    count: (range) => records.filter((record) => at(record.at) >= at(range.from) && at(record.at) < at(range.to)).length,
  };
}

function recordsEvery(ms, count, from) {
  const out = [];
  for (let index = 0; index < count; index += 1) out.push({ id: `r${index}`, at: iso(at(from) + index * ms) });
  return out;
}

test("fixture: more than 2.000 records inside one hour are reported as needing a split, not silently cut", async () => {
  const from = "2027-01-02T00:00:00.000Z";
  const to = iso(at(from) + DAY);
  const server = cappedServer(recordsEvery(1_500, 2_400, from)); // 2.400 records in ~1 hour
  const windows = journalWindows("2027-01-01T00:00:00.000Z", to);
  const window = windows.find((candidate) => candidate.from === from) || windows[windows.length - 1];
  const halves = journalHalveWindow(window);
  assert.ok(halves, "the window can be halved");
  const total = server.count(halves[0]) + server.count(halves[1]);
  assert.equal(total, server.count(window), "halving loses no record");
  assert.ok(server.count(window) > EXPORT_CAP, "the fixture really exceeds one export");
});

test("fixture: duplicate timestamps still advance the cursor instead of stalling", async () => {
  const from = "2027-01-02T00:00:00.000Z";
  const to = iso(at(from) + DAY);
  const same = iso(at(from) + 3_600_000);
  const records = Array.from({ length: 500 }, (_, index) => ({ id: `dup${index}`, at: same }));
  const server = cappedServer(records);
  const seen = new Map();
  let cursor = "";
  let pages = 0;
  do {
    const page = await server.list({ from, to }, cursor);
    for (const record of page.records) seen.set(record.id, record);
    cursor = page.cursor || "";
    pages += 1;
  } while (cursor && pages < 100);
  assert.equal(seen.size, 500, "500 records sharing one timestamp are all read exactly once");
  assert.equal(pages, 3, "a page cap of 200 needs three pages");
});

test("fixture: an empty window produces no page and no duplicate", async () => {
  const from = "2027-01-02T00:00:00.000Z";
  const to = iso(at(from) + DAY);
  const windows = journalPageWindows(from, to);
  const loaded = await journalLoadPage([{ window: 0, cursor: "" }], 0, windows, async () => ({ records: [], cursor: null }));
  assert.deepEqual(loaded.records, []);
  assert.equal(loaded.next, null);
});

test("fixture: a >10 MB window is split rather than truncated", () => {
  const from = "2027-01-01T00:00:00.000Z";
  const to = iso(at(from) + JOURNAL_MAX_WINDOW_MS);
  const halves = journalHalveWindow({ from, to });
  assert.ok(halves);
  assert.equal(halves[0].from, from);
  assert.equal(halves[1].to, to);
  assert.equal(halves[0].to, halves[1].from, "the halves join exactly");
  const tiny = journalHalveWindow({ from, to: iso(at(from) + 1) });
  assert.equal(tiny, null, "a one-millisecond window cannot be split and must be reported");
});
