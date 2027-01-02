import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isLogQuietHour, nextLogWindowOpensAt, vietnamHour, LOG_QUIET_END_HOUR } from "../web/src/log-quiet-hours.ts";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const at = (iso) => new Date(iso);

test("the quiet window is exactly 00:00 inclusive to 05:00 exclusive in Vietnam time", () => {
  assert.equal(isLogQuietHour(at("2027-01-01T16:59:59.000Z")), false, "23:59:59 VN is still a normal turn");
  assert.equal(isLogQuietHour(at("2027-01-01T17:00:00.000Z")), true, "00:00:00 VN is quiet");
  assert.equal(isLogQuietHour(at("2027-01-01T21:59:59.000Z")), true, "04:59:59 VN is quiet");
  assert.equal(isLogQuietHour(at("2027-01-01T22:00:00.000Z")), false, "05:00:00 VN opens again");
  assert.equal(vietnamHour(at("2027-01-01T17:00:00.000Z")), 0);
  assert.equal(vietnamHour(at("2027-01-01T22:00:00.000Z")), LOG_QUIET_END_HOUR);
});

test("the host machine time zone cannot move the window", () => {
  const original = process.env.TZ;
  try {
    for (const zone of ["UTC", "America/New_York", "Asia/Ho_Chi_Minh", "Europe/Berlin"]) {
      process.env.TZ = zone;
      assert.equal(isLogQuietHour(at("2027-01-01T17:00:00.000Z")), true, `00:00 VN under ${zone}`);
      assert.equal(isLogQuietHour(at("2027-01-01T22:00:00.000Z")), false, `05:00 VN under ${zone}`);
    }
  } finally {
    if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
  }
});

test("every night of a week is quiet and every day is not", () => {
  for (let day = 0; day < 7; day += 1) {
    const midnightVn = Date.UTC(2027, 0, 1 + day, 0, 0, 0) - 7 * 3_600_000;
    for (let hour = 0; hour < 24; hour += 1) {
      const instant = new Date(midnightVn + hour * 3_600_000);
      assert.equal(isLogQuietHour(instant), hour < 5, `day ${day} hour ${hour}`);
    }
  }
});

test("the window opens again at 05:00 Vietnam, not at the host 05:00", () => {
  const inside = nextLogWindowOpensAt(at("2027-01-01T18:30:00.000Z"));
  assert.equal(inside.toISOString(), "2027-01-01T22:00:00.000Z");
  const alreadyOpen = at("2027-01-02T03:00:00.000Z");
  assert.equal(nextLogWindowOpensAt(alreadyOpen).toISOString(), alreadyOpen.toISOString());
  const justBefore = nextLogWindowOpensAt(at("2027-01-01T21:59:59.999Z"));
  assert.equal(justBefore.toISOString(), "2027-01-01T22:00:00.000Z");
});

test("the web funnel blocks the request itself, not just the scheduler", () => {
  const logger = read("web/src/runtime-logger.ts");
  const funnel = logger.slice(logger.indexOf("async function send("), logger.indexOf("export async function sendWebRuntimeLog("));
  assert.match(funnel, /if \(isLogQuietHour\(new Date\(\)\)\)/, "the single send funnel is gated");
  assert.match(funnel, /upload_deferred_quiet_hours/, "a deferred turn is recorded durably and locally");
  const gateAt = funnel.indexOf("isLogQuietHour(new Date())");
  const requestAt = funnel.indexOf("uploadRuntimeLog(");
  assert.ok(gateAt > 0 && requestAt > gateAt, "the gate runs before the request is built");
  assert.equal((logger.match(/uploadRuntimeLog\(/g) || []).length, 1, "one funnel owns every Web upload");
});

test("a suppressed scheduled turn does not spend the retry budget", () => {
  const logger = read("web/src/runtime-logger.ts");
  const scheduled = logger.slice(logger.indexOf("export async function maybeSendScheduledWebLog("), logger.indexOf("function installPerformanceObservers("));
  const gateAt = scheduled.indexOf("isLogQuietHour(new Date())");
  const budgetAt = scheduled.indexOf(":attempts");
  assert.ok(gateAt > 0, "the scheduler checks the window");
  assert.ok(budgetAt > gateAt, "and checks it before it records an attempt");
  assert.doesNotMatch(scheduled, /queue|replay|flushAll/i, "nothing is flushed all at once after 05:00");
});
test("the Worker checkpoint cron never starts a log request inside the quiet window", () => {
  const index = read("service/src/index.ts");
  const marker = "const tick = new Date(controller.scheduledTime);";
  const start = index.indexOf(marker);
  assert.ok(start > 0, "the checkpoint scheduler is present");
  const block = index.slice(start, index.indexOf("shouldRetryDailyLauncherPassword", start));
  assert.doesNotMatch(block, /vnTime\.getUTCHours\(\) === 0/, "the 00:00 VN checkpoint slot is gone");
  assert.match(block, /vnTime\.getUTCHours\(\) >= 6/, "the first normal turn after the window is 06:00 VN");
  assert.match(block, /uploadRuntimeLog\(/, "the block really is the log checkpoint");
  assert.equal((block.match(/uploadRuntimeLog\(/g) || []).length, 1, "exactly one checkpoint upload path remains");
});