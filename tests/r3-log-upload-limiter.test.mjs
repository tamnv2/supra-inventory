import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createUploadLimiter, WORKER_DEVICE_LIMITER } from "../service/src/log-upload-limiter.ts";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("a failed upload never arms the window, so the honest retry is not 429", () => {
  const limiter = createUploadLimiter(30_000);
  const first = limiter.begin("device-a", 1_000);
  assert.equal(first.allowed, true, "first attempt is admitted");
  limiter.abort(first.ticket);
  const retry = limiter.begin("device-a", 1_001);
  assert.equal(retry.allowed, true, "retrying straight after a failure is admitted");
  assert.equal(retry.retryAfterSeconds, 0);
});

test("a completed upload arms the window with a real retry-after", () => {
  const limiter = createUploadLimiter(30_000);
  const first = limiter.begin("device-b", 5_000);
  limiter.complete(first.ticket, 5_400);
  const blocked = limiter.begin("device-b", 5_400);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 30, "the whole window still remains");
  const midway = limiter.begin("device-b", 20_400);
  assert.equal(midway.allowed, false);
  assert.equal(midway.retryAfterSeconds, 15, "the remainder is reported, not the full window");
  const afterWindow = limiter.begin("device-b", 35_400);
  assert.equal(afterWindow.allowed, true, "the window expires exactly at windowMs");
});

test("an in-flight duplicate is rejected without punishing a later honest retry", () => {
  const limiter = createUploadLimiter(30_000);
  const first = limiter.begin("device-c", 1_000);
  assert.equal(first.allowed, true);
  const duplicate = limiter.begin("device-c", 1_500);
  assert.equal(duplicate.allowed, false, "two concurrent uploads of one device are serialised");
  assert.ok(duplicate.retryAfterSeconds >= 1);
  limiter.abort(first.ticket);
  const retry = limiter.begin("device-c", 1_600);
  assert.equal(retry.allowed, true);
});

test("one device cannot block another and the window is per key", () => {
  const limiter = createUploadLimiter(30_000);
  const a = limiter.begin("device-a", 1_000);
  limiter.complete(a.ticket, 1_000);
  assert.equal(limiter.begin("device-b", 1_000).allowed, true);
  assert.equal(limiter.begin("device-a", 1_000).allowed, false);
});

test("a clock that steps backwards never creates an eternal block", () => {
  const limiter = createUploadLimiter(30_000);
  const first = limiter.begin("device-d", 100_000);
  limiter.complete(first.ticket, 100_000);
  const stepped = limiter.begin("device-d", 50_000);
  assert.equal(stepped.allowed, true, "a negative elapsed time is not a live window");
});

test("both device log routes share the limiter and arm the window only on completion", () => {
  for (const path of ["service/src/launcher-diagnostics.ts", "service/src/pda-management-diagnostics.ts"]) {
    const source = read(path);
    assert.match(source, /createUploadLimiter\(\d+_?\d*\)/, `${path} builds a limiter`);
    assert.match(source, /let uploaded = false;/, `${path} tracks completion`);
    assert.match(source, /if \(uploaded\)[^\n]*\.complete\(/, `${path} arms the window on success`);
    assert.match(source, /else [^\n]*\.abort\(/, `${path} releases the reservation on failure`);
    assert.match(source, /WORKER_DEVICE_LIMITER/, `${path} names the limiter as the 429 source`);
    assert.doesNotMatch(source, /lastUploadByDevice|lastUploadByIdentity/, `${path} no longer keeps the old reserve-before-upload map`);
  }
  const launcher = read("service/src/launcher-diagnostics.ts");
  assert.match(launcher, /\{ "retry-after": String\(decision\.retryAfterSeconds\) \}/);
  const pda = read("service/src/pda-management-diagnostics.ts");
  assert.match(pda, /\{ "retry-after": String\(decision\.retryAfterSeconds\) \}/, "the pda route now returns Retry-After too");
});

test("the limiter 429 is distinguishable from an edge or downstream 429", () => {
  assert.equal(WORKER_DEVICE_LIMITER, "WORKER_DEVICE_LIMITER");
  for (const path of ["service/src/launcher-diagnostics.ts", "service/src/pda-management-diagnostics.ts"]) {
    const source = read(path);
    assert.match(source, /source: WORKER_DEVICE_LIMITER/, `${path} labels its own 429`);
  }
});
