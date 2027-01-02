import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../web/src/operational-app.ts", import.meta.url), "utf8");

function slice(from, to) {
  const start = app.indexOf(from);
  assert.ok(start >= 0, `found ${from}`);
  const end = app.indexOf(to, start + from.length);
  assert.ok(end > start, `found ${to} after ${from}`);
  return app.slice(start, end);
}

test("the range instant is taken once per query, never twice in one call", () => {
  assert.doesNotMatch(app, /journalRange\(\)\.from, journalRange\(\)\.to/,
    "two journalRange() calls in one expression can straddle a millisecond");
  assert.doesNotMatch(app, /journalWindows\(journalRange\(\)/,
    "the export range must come from the snapshot, not a fresh Date.now()");
  const snapshot = slice("function journalSnapshot(", "type JournalFrozen");
  const rangeReads = snapshot.match(/journalRange\(\)/g) || [];
  assert.equal(rangeReads.length, 1, "journalSnapshot reads the clock exactly once");
  assert.ok(snapshot.includes("rootR2SeverityFilter"), "snapshot captures rootR2SeverityFilter once");
  assert.ok(snapshot.includes("asOf"), "snapshot carries received_at cutoff asOf");
  // GD2 Owner decision: device/app_version/shift filters removed from 5 R2 tabs with no hidden filters.
  assert.doesNotMatch(app, /rootR2DeviceFilter|rootR2AppVersionFilter|rootR2ShiftFilter/);
});

test("the export pass reuses the snapshot instead of the live filter variables", () => {
  const exportBlock = slice('#export-journal-logs', "} finally {");
  assert.match(exportBlock, /const exportView = journalActiveView\(\);/);
  assert.match(exportBlock, /const frozen = await freezeJournalView\(exportView\);/);
  assert.match(exportBlock, /const query = frozen\.query;/);
  assert.match(exportBlock, /listJournalWindow\(window, query\)/);
  assert.doesNotMatch(exportBlock, /\.\.\.\(rootR2SeverityFilter/, "no live severity read during export");
  assert.doesNotMatch(exportBlock, /severity: rootR2SeverityFilter/, "no live severity read during export");
  assert.match(exportBlock, /source: query\.source/, "the server manifest gets the snapshot source");
  assert.match(exportBlock, /date_mode: dateMode/, "the date mode is snapshotted too");
});

test("a filter or tab change mid-export stops the pass instead of mixing two queries", () => {
  assert.match(app, /let journalLoadGeneration = 0;/);
  const exportBlock = slice('#export-journal-logs', "} finally {");
  assert.match(exportBlock, /const clickGeneration = journalLoadGeneration;/);
  assert.match(exportBlock, /const exportGeneration = clickGeneration;/);
  assert.match(exportBlock, /if \(exportGeneration !== journalLoadGeneration\)/, "the pass aborts on change");
  assert.match(exportBlock, /throw new Error\(/, "and it reports instead of silently producing a short ZIP");
});

test("a stale journal list response cannot repaint a newer tab or filter", () => {
  const load = slice("async function loadLogs(): Promise<void> {", "if (view === \"AUDIT\") {");
  assert.match(load, /const journalGeneration = journalLoadGeneration;/);
  assert.match(load, /const frozen = await freezeJournalView\(view\);/);
  assert.match(load, /journalPageWindows\(query\.from, query\.to\)/);
  assert.match(load, /if \(journalGeneration !== journalLoadGeneration \|\| journalActiveView\(\) !== view \|\| query\.source !== view\) return;/,
    "the awaited response is dropped when the query moved on");
  const reset = slice("function resetJournalViewState(): void {", "function downloadZipBytes");
  assert.match(reset, /journalLoadGeneration \+= 1;/, "every tab/filter reset bumps the generation");
  assert.match(reset, /journalFrozen = null;/, "and drops the frozen browse pass");
});
