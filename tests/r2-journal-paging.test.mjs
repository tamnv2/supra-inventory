import test from "node:test";
import assert from "node:assert/strict";
import {
  JOURNAL_MAX_WINDOW_MS,
  JOURNAL_MIN_SPLIT_MS,
  journalHalveWindow,
  journalLoadPage,
  journalNextPage,
  journalPageWindows,
  journalWindows,
} from "../web/src/journal-range.ts";

const DAY = 86_400_000;
const from = "2026-10-01T00:00:00.000Z";
const to = "2026-12-30T00:00:00.000Z"; // 90 days

test("pages walk the whole range newest window first and never overlap", () => {
  const pages = journalPageWindows(from, to);
  const ascending = journalWindows(from, to);
  assert.equal(pages.length, ascending.length);
  assert.deepEqual(pages, [...ascending].reverse(), "newest window first");
  assert.equal(pages[0].to, to, "the newest window ends at the range end");
  assert.equal(pages[pages.length - 1].from, from, "the oldest window starts at the range start");
  for (let index = 0; index < pages.length; index += 1) {
    const span = Date.parse(pages[index].to) - Date.parse(pages[index].from);
    assert.ok(span > 0 && span <= JOURNAL_MAX_WINDOW_MS, `window ${index} stays inside the server cap`);
    if (index + 1 < pages.length) assert.equal(pages[index].from, pages[index + 1].to, "contiguous");
  }
});

test("next page follows the cursor inside a window, then advances, then stops", () => {
  assert.deepEqual(journalNextPage({ window: 0, cursor: "" }, 3, "50"), { window: 0, cursor: "50" });
  assert.deepEqual(journalNextPage({ window: 0, cursor: "50" }, 3, ""), { window: 1, cursor: "" });
  assert.deepEqual(journalNextPage({ window: 1, cursor: "" }, 3, ""), { window: 2, cursor: "" });
  assert.equal(journalNextPage({ window: 2, cursor: "" }, 3, ""), null, "no page after the last window");
  assert.equal(journalNextPage({ window: 0, cursor: "" }, 1, ""), null, "one-window range ends at once");
});

function fakeServer(pages) {
  return async (range, cursor) => {
    const stored = pages[range.from] || [];
    const offset = cursor ? Number(cursor) : 0;
    const chunk = stored.slice(offset, offset + 2);
    const nextOffset = offset + chunk.length;
    return { records: chunk, cursor: nextOffset < stored.length ? String(nextOffset) : null };
  };
}

test("a page load reaches records before and after an empty window, exactly once", async () => {
  const windows = journalPageWindows(from, to);
  assert.equal(windows.length, 3);
  // Newest window empty, middle window empty, oldest window holds three records.
  const oldest = windows[2];
  const server = fakeServer({ [oldest.from]: [{ id: "a" }, { id: "b" }, { id: "c" }] });
  const pages = [{ window: 0, cursor: "" }];
  const seen = [];
  for (let step = 0; step < 20; step += 1) {
    const loaded = await journalLoadPage(pages, step, windows, server);
    if (!loaded.page) break;
    for (const record of loaded.records) seen.push(record.id);
    if (!loaded.next) break;
    pages[step + 1] = loaded.next;
  }
  assert.deepEqual(seen, ["a", "b", "c"], "every record is reached once, none duplicated");
});

test("an all-empty range ends cleanly instead of looping", async () => {
  const windows = journalPageWindows(from, to);
  const pages = [{ window: 0, cursor: "" }];
  let calls = 0;
  const server = fakeServer({});
  const loaded = await journalLoadPage(pages, 0, windows, async (range, cursor) => { calls += 1; return server(range, cursor); });
  assert.equal(calls, windows.length, "each window is asked once, then the walk stops");
  assert.deepEqual(loaded.records, []);
  assert.equal(loaded.next, null);
  assert.deepEqual(pages[0], { window: windows.length - 1, cursor: "" }, "the pointer lands on the oldest window");
});

test("halving keeps the two halves contiguous and equal to the parent", () => {
  const window = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-10T00:00:00.000Z" };
  const halves = journalHalveWindow(window);
  assert.ok(halves, "a 9-day window can be halved");
  assert.equal(halves[0].from, window.from);
  assert.equal(halves[0].to, halves[1].from, "halves join");
  assert.equal(halves[1].to, window.to);
  assert.equal(Date.parse(halves[1].to) - Date.parse(halves[0].from), Date.parse(window.to) - Date.parse(window.from));
});

test("a window at the split floor is reported, not split forever", () => {
  const floor = new Date(Date.parse(from) + JOURNAL_MIN_SPLIT_MS).toISOString();
  assert.equal(journalHalveWindow({ from, to: floor }), null);
  assert.equal(journalHalveWindow({ from, to: new Date(Date.parse(from) + JOURNAL_MIN_SPLIT_MS + 1).toISOString() }) !== null, true);
  assert.equal(journalHalveWindow({ from: "bogus", to: floor }), null);
});

test("a window over the export cap is split until every piece fits", () => {
  const limits = { maxRecords: 2_000 };
  const start = "2026-12-01T00:00:00.000Z";
  const counts = new Map([[`${start}/${31}`, 5_000]]); // one 31-day window with 5.000 records
  const pieces = [];
  const plan = (window, depth) => {
    const spanDays = (Date.parse(window.to) - Date.parse(window.from)) / DAY;
    const count = counts.get(`${window.from}/${Math.round(spanDays)}`) ?? Math.round(5_000 * (spanDays / 31));
    if (count <= limits.maxRecords) { pieces.push({ ...window, count }); return; }
    const halves = depth < 12 ? journalHalveWindow(window) : null;
    assert.ok(halves, "a 31-day window must always be splittable");
    plan(halves[0], depth + 1);
    plan(halves[1], depth + 1);
  };
  plan({ from: start, to: new Date(Date.parse(start) + 31 * DAY).toISOString() }, 0);
  assert.ok(pieces.length >= 3, "5.000 records cannot fit one 2.000-record export");
  assert.ok(pieces.every((piece) => piece.count <= limits.maxRecords), "every piece fits the cap");
  for (let index = 0; index + 1 < pieces.length; index += 1) {
    assert.equal(pieces[index].to, pieces[index + 1].from, "pieces stay contiguous");
  }
  assert.equal(pieces[0].from, start);
  assert.equal(Date.parse(pieces[pieces.length - 1].to), Date.parse(start) + 31 * DAY);
  assert.equal(pieces.reduce((sum, piece) => sum + piece.count, 0), 5_000, "no record is dropped");
});
