# D173 R3 — log hardening (Owner order 2027-01-02)

Scope: areas A (journal Web + ZIP), C (quiet window 00:00–05:00 VN) and E (HTTP 429)
of the SUPRA 02 R3 order, on base `3e39e41d244fe04e10ee51810638547989aa307b`.

## 1. Device log limiter was reserving the window before the upload finished

`service/src/launcher-diagnostics.ts` stored `lastUploadByDevice.set(deviceKey, now)`
**before** `uploadRuntimeLog(...)` ran, and `pda-management-diagnostics.ts` did the
same with `lastUploadByIdentity`. Every slow or failed upload therefore consumed the
30 s / 10 s window, and the honest retry that followed was answered with 429
`LAUNCHER_LOG_RATE_LIMITED` / `PDA_MANAGEMENT_LOG_RATE_LIMITED`. That is a retry
amplifier, not a duplicate suppressor.

Fix: `service/src/log-upload-limiter.ts` gives a two-phase limiter. `begin()` takes an
in-flight reservation, `complete()` arms the window, `abort()` releases the
reservation without arming it. Both routes use it, label their own 429 with
`source: "WORKER_DEVICE_LIMITER"` so it can be told apart from an edge or downstream
429, and return `Retry-After` plus `retry_after_seconds`.

## 2. Journal list and ZIP export read the clock and the filters more than once

- `journalWindows(journalRange().from, journalRange().to)` called `journalRange()` twice,
  so in ALL mode the two ends of the range came from two different instants. The same
  double read existed in the journal header.
- The export read `rootR2SeverityFilter`, `rootR2DeviceFilter`, `rootR2AppVersionFilter`
  and `rootR2ShiftFilter` live for **every** window and again for the manifest, so a
  filter changed mid-export could mix two queries into one ZIP.

Fix: `journalSnapshot(source)` reads the range instant, the source and all four filters
exactly once, and the same `JournalQuery` drives the list pass, the server manifest and
the ZIP manifest. If the journal generation changes mid-export the pass stops with an
error instead of writing a short archive. `journalLoadGeneration` also drops a list
response that belongs to a tab or filter the operator already left.

## 3. Quiet window 00:00–05:00 Asia/Ho_Chi_Minh

`web/src/log-quiet-hours.ts` is the shared pure predicate (00:00 inclusive, 05:00
exclusive, host zone irrelevant). It gates the single Web send funnel
`send()` in `web/src/runtime-logger.ts` before the request is built, and
`maybeSendScheduledWebLog` checks it before it spends a slot attempt, so a suppressed
turn does not consume the retry budget.

The Worker checkpoint cron in `service/src/index.ts` used to open an upload slot at
00:00 VN. That slot is gone; the 06:00 turn is the first normal turn after the window
and carries the same day boundary. Nothing is replayed one by one.

## 4. Two stale assertions, no behaviour change

`tests/r2-archive-receipt-clients.test.mjs` still asserted the pre-#1110 inline
`sha256Hex(JSON.stringify(body.payload ?? null))` comparison. It now asserts the
`verifySealedPayloadHash` verdicts and the same fail-closed errors. Neither test was
weakened or skipped.

## 5. Not claimed

- No measured use reduction is attributed to this change: no Cloudflare read credential
  is available in this environment, so Worker requests, Durable Object requests and
  rows read/written, R2 operations and bytes could not be sampled before/after.
- ALL mode is still bounded by the server retention floor (INFO 30 days, ERROR 90 days).
  Data held under `r2_retention_hold` older than that floor stays invisible to ALL;
  removing the ceiling needs a server-declared archive floor, which does not exist yet.
- FIELD PASS and OWNER PASS are not claimed.
