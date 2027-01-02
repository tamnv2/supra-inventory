import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JOURNAL_MAX_WINDOW_MS, journalDayRange, journalWindows } from "../web/src/journal-range.ts";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("a journal day is the Asia/Ho_Chi_Minh calendar day, not a shift boundary", () => {
  assert.deepEqual(journalDayRange("2027-01-02"), {
    from: "2027-01-01T17:00:00.000Z",
    to: "2027-01-02T17:00:00.000Z",
  });
  // The same calendar day must resolve identically whatever the machine zone is.
  const original = process.env.TZ;
  for (const zone of ["UTC", "America/New_York", "Asia/Ho_Chi_Minh"]) {
    process.env.TZ = zone;
    assert.equal(journalDayRange("2027-01-02").from, "2027-01-01T17:00:00.000Z", `zone ${zone}`);
    assert.equal(journalDayRange("2027-01-02").to, "2027-01-02T17:00:00.000Z", `zone ${zone}`);
  }
  if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
  assert.throws(() => journalDayRange("2027-1-2"), /INVALID_JOURNAL_DAY/);
});

test("windows join [from, to) with no gap, no overlap and a clipped last window", () => {
  const from = "2026-10-01T00:00:00.000Z";
  const to = "2026-12-30T00:00:00.000Z";
  const windows = journalWindows(from, to);
  assert.equal(windows.length, 3, "90 days needs three 31-day windows");
  assert.equal(windows[0].from, from);
  assert.equal(windows[windows.length - 1].to, to);
  for (let index = 0; index < windows.length; index += 1) {
    const span = Date.parse(windows[index].to) - Date.parse(windows[index].from);
    assert.ok(span > 0 && span <= JOURNAL_MAX_WINDOW_MS, `window ${index} stays inside the server cap`);
    if (index > 0) assert.equal(windows[index].from, windows[index - 1].to, "contiguous");
  }
  const covered = windows.reduce((sum, w) => sum + (Date.parse(w.to) - Date.parse(w.from)), 0);
  assert.equal(covered, Date.parse(to) - Date.parse(from), "exact coverage");
});

test("empty, inverted and exactly-one-window ranges", () => {
  const from = "2026-11-01T00:00:00.000Z";
  assert.equal(journalWindows(from, from).length, 0);
  assert.equal(journalWindows("2026-11-02T00:00:00.000Z", from).length, 0);
  assert.equal(journalWindows("bogus", from).length, 0);
  const exactly = journalWindows(from, new Date(Date.parse(from) + JOURNAL_MAX_WINDOW_MS).toISOString());
  assert.equal(exactly.length, 1, "31 days fits one request");
  const oneMsMore = journalWindows(from, new Date(Date.parse(from) + JOURNAL_MAX_WINDOW_MS + 1).toISOString());
  assert.equal(oneMsMore.length, 2, "one millisecond over splits");
  assert.equal(Date.parse(oneMsMore[1].to) - Date.parse(oneMsMore[1].from), 1);
});

test("journal renders exactly the seven ordered tabs and no legacy Web list under another tab", () => {
  const app = read("web/src/operational-app.ts");
  const order = ["Log web inventory R2", "Log apk báo hàng R2", "Log apk launcher R2",
    "Log exe Agent báo hàng R2", "Log exe Manager PDA R2", "Log thao tác", "Quyền AI đọc log"];
  let cursor = -1;
  for (const label of order) {
    const at = app.indexOf(`"${label}"`);
    assert.ok(at > cursor, `tab ${label} is declared in order`);
    cursor = at;
  }
  const logs = app.slice(app.indexOf("function renderLogs(): string {"), app.indexOf("function renderLegacyLogs(): string {"));
  assert.ok(!logs.includes("Log Web gần đây"), "the legacy Web list must not render under the R2 tabs");
  assert.ok(!logs.includes("renderRuntimeLogSummary()"), "the legacy summary must not render under the R2 tabs");
  for (const source of ["WEB", "ANDROID", "LAUNCHER", "AGENT", "MANAGER"]) {
    assert.ok(logs.includes(`"${source}"`) || app.includes(`  ${source}: "`), `source ${source} is addressable`);
  }
});
