import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const source = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const quiet = () => source("relay-agent/AgentLogQuietHours.cs");
const bridge = () => source("relay-agent/AgentLogUploadBridge.cs");
const slice = (text, startMarker, endMarker) => {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, "missing start marker " + startMarker);
  const end = endMarker ? text.indexOf(endMarker, start) : text.length;
  assert.ok(end > start, "missing end marker " + endMarker);
  return text.slice(start, end);
};

test("Owner R3 quiet window is half-open 00:00 inclusive to 05:00 exclusive on the Vietnam clock", () => {
  const text = quiet();
  assert.match(text, /BlockedFrom\s*=\s*TimeSpan\.FromHours\(0\)/);
  assert.match(text, /BlockedUntil\s*=\s*TimeSpan\.FromHours\(5\)/);
  assert.match(text, /return t >= BlockedFrom && t < BlockedUntil;/);
  // Vietnam wall clock only: one reused VN source, no machine-local clock.
  assert.match(text, /D167SkuSchedule\.VNNow\(\)/);
  assert.doesNotMatch(text, /DateTime\.Now/);
  assert.doesNotMatch(text, /TimeZoneInfo\.Local/);
  assert.doesNotMatch(text, /ToLocalTime\(/);
});

test("Predicate boundaries 23:59:59, 00:00, 04:59:59, 05:00 are exercised by the native self-test", () => {
  const text = quiet();
  assert.match(text, /var before = day\.AddSeconds\(-1\);\s*\/\/ 2027-01-01 23:59:59 VN/);
  assert.match(text, /var midnight = day;\s*\/\/ 00:00:00 VN/);
  assert.match(text, /var lastBlocked = day\.AddHours\(5\)\.AddSeconds\(-1\);\s*\/\/ 04:59:59 VN/);
  assert.match(text, /var open = day\.AddHours\(5\);\s*\/\/ 05:00:00 VN/);
  assert.match(text, /if \(!IsBlocked\(midnight\)\) return false;/);
  assert.match(text, /if \(!IsBlocked\(lastBlocked\)\) return false;/);
  assert.match(text, /if \(IsBlocked\(open\)\) return false;/);
  assert.match(text, /if \(IsBlocked\(before\)\) return false;/);
  // 00:00 VN == 17:00Z previous day; 05:00 VN == 22:00Z previous day.
  assert.match(text, /new DateTime\(2027, 1, 1, 22, 0, 0, DateTimeKind\.Utc\)/);
  assert.match(text, /new DateTime\(2027, 1, 1, 17, 0, 0, DateTimeKind\.Utc\)/);
});

test("Machine time zone that is not Vietnam cannot open the window", () => {
  const text = quiet();
  // The VN wall clock must come from a UTC instant plus the VN zone id; a local
  // Kind result would mean the machine clock leaked into the decision.
  assert.match(text, /if \(vnFromUtc\.Kind == DateTimeKind\.Local\) return false;/);
  assert.match(text, /TimeZoneInfo\.ConvertTimeFromUtc\(/);
  assert.match(text, /TimeZoneInfo\.FindSystemTimeZoneById\("SE Asia Standard Time"\)/);
  // A local-clock implementation would drift from UTC + VN offset and fail here.
  assert.match(text, /if \(Math\.Abs\(\(VnNow\(\) - utcNow - vnOffsetNow\)\.TotalSeconds\) > 5\) return false;/);
  assert.match(source("relay-agent/D167SkuSchedule.cs"), /internal static DateTime VNNow\(\)/);
  assert.match(source("relay-agent/D167SkuSchedule.cs"), /ConvertTimeFromUtc\(\s*DateTime\.UtcNow,/);
});

test("Every log-upload request start passes the gate immediately before the HTTP request", () => {
  const text = bridge();
  const request = slice(text, "private UploadAttempt UploadWorkerR2(", "private static bool TerminalR2Receipt(");
  const gate = request.indexOf("AgentLogQuietHours.ShouldStartRequest(");
  const http = request.indexOf("(HttpWebRequest)WebRequest.Create(parsed)");
  assert.ok(gate >= 0, "quiet-hour gate missing from UploadWorkerR2");
  assert.ok(http > gate, "gate must run before the HTTP request is created");
  assert.ok(request.indexOf("DateTime quietOpenUtc;") < gate, "gate must read the VN clock on every request");
  assert.ok(request.indexOf("return UploadAttempt.QuietHoursDeferred;") > gate, "blocked request must be reported, not sent");
  // Exactly one start decision: an in-flight request cannot be re-gated later, so
  // a request already past the gate finishes and its ACK is still applied.
  assert.equal((text.match(/ShouldStartRequest\(/g) || []).length, 1);
});

test("A blocked request stays durably spooled and re-arms at VN 05:00 without a busy retry", () => {
  const text = bridge();
  const defer = slice(text, "private void DeferQuietHours(", "private UploadAttempt UploadWorkerR2(");
  assert.match(defer, /SetNextUploadAttemptNotEarlierThan\(NextStaggeredMorningSlotUtc\(vnOpen, _instanceId\)\);/);
  assert.match(defer, /reason=QUIET_HOURS_VN_0000_0500/);
  assert.doesNotMatch(defer, /RegisterUploadFailure\(/);
  assert.doesNotMatch(defer, /File\.Delete\(/);
  // Failure backoff uses capped exponential backoff with jitter, never shortened by quiet-hours defer.
  assert.match(text, /SetNextUploadAttemptNotEarlierThan\(ComputeBackoffUtc\(_uploadFailureStreak, UtcNow\(\)\)\);/);
  // Durable spool is untouched: bundles are only deleted after a sent+ACKed request.
  const loop = slice(text, "private void TryFlushPending(AgentSession session)", "private void LoadRetryState()");
  const gateCall = loop.indexOf("var attempt = UploadWorkerR2(session, bundle);");
  const deferBreak = loop.indexOf("if (attempt == UploadAttempt.QuietHoursDeferred || attempt == UploadAttempt.RateLimited) break;");
  const failBranch = loop.indexOf("if (attempt != UploadAttempt.Sent)");
  assert.ok(gateCall >= 0, "per-request attempt missing from the batch loop");
  assert.ok(deferBreak > gateCall, "a deferred request must stop the batch instead of failing it");
  assert.ok(failBranch > deferBreak, "a deferred request must not run the failure branch");
  assert.equal(loop.slice(deferBreak, failBranch).includes("RegisterUploadFailure"), false,
    "quiet hours must never be recorded as an upload failure");
  assert.ok(loop.indexOf("File.Delete(path);") > gateCall, "spool is deleted only after a sent request");
  assert.ok(!loop.includes("TerminalR2Receipt(result, bundle)"), "ACK validation stays in the request method");
  assert.match(text, /if \(!TerminalR2Receipt\(result, bundle\)\)/);
});

test("Mid-batch blocking and already-ACKed records are covered by the native self-test and CI", () => {
  const text = quiet();
  assert.match(text, /var clocks = new\[\] \{ day\.AddSeconds\(-2\), before, midnight, day\.AddSeconds\(30\) \};/);
  assert.match(text, /if \(started != 2\) return false;/);
  assert.match(text, /if \(!ShouldStartRequest\(before, out next\)\) return false;/);
  assert.match(text, /var morningA = AgentLogUploadBridge\.NextStaggeredMorningSlotUtc\(midnight, "agent-a"\);/);
  assert.match(source("relay-agent/Program.cs"), /--r3-quiet-hours-self-test/);
  assert.match(source("relay-agent/Program.cs"), /AgentLogQuietHours\.SelfTest\(\)/);
  const workflow = source(".github/workflows/verify-relay-agent.yml");
  assert.ok(workflow.includes("--r3-quiet-hours-self-test"), "CI must execute the quiet-hour self-test");
  assert.ok(workflow.includes("tests/d173-r3-agent-quiet-hours.test.mjs"), "CI must run this source contract");
});

test("Quiet hours never gate audit, log view/download, business traffic or other cron", () => {
  const text = bridge();
  // Sealing (durable local recording) stays fully available inside the window.
  for (const marker of ["private string SealFromCheckpoint(", "WriteCheckpoint(now);", "File.Move(temp, pendingPath)"]) {
    assert.ok(text.includes(marker), "missing durable seal marker " + marker);
  }
  const seal = slice(text, "private string SealFromCheckpoint(", "private long PendingBoundary(");
  assert.equal((seal.match(/AgentLogQuietHours/g) || []).length, 0, "sealing must never be blocked by quiet hours");
  assert.equal((text.match(/ShouldStartRequest\(/g) || []).length, 1);
  const quietRefs = text.split("\n").filter(line => line.includes("AgentLogQuietHours"));
  assert.ok(quietRefs.length <= 3, "quiet hours must stay out of unrelated Agent paths: " + quietRefs.length);
  for (const line of quietRefs) {
    assert.ok(!/Business|WMS|Confirm|PickList|Audit|Shift|Otp|Kiosk/i.test(line), "quiet hours must not touch business logic: " + line);
  }
});
