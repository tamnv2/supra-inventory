# PACK8 · GĐ2 Backend PDA 1291 Contract

- **Branch**: `feat/pack8-g2-pda-backend`
- **Base SHA (`supra-inventory` `origin/main`)**: `f71b99293ad4748eb59d4c751548041c00779dd1`
- **Scope**: Backend PDA (`service/src/launcher-diagnostics.ts`, `service/src/runtime-logs-core.ts`, `service/src/pda-manager-relay.ts`). D172/OBPP, Agent, Web/Inventory non-PDA logs, OTP, Bluetooth, and Android policy are untouched in GĐ2.
- **Compatibility**: Backward-compatible with existing APK `0.4.22` and Manager `1.0.27` (OTA OPTIONAL).

---

## 1. P0 · Log Drive (`v1`)

### Endpoints
- `POST /api/pda/launcher/logs` (header `x-supra-launcher-log-version: 1`)
- `GET /api/pda/launcher/logs/status?device_key=<64hex>&bundle_id=<32|64hex>[&content_sha256=<64hex>]`

### Bundle Identity & GĐ3 Java Test Vectors
- **Accepted `bundle_id` format**: exact legacy `32`-hex (`^[a-f0-9]{32}$`) OR new `64`-hex (`^[a-f0-9]{64}$`). Any other length/format returns `400 INVALID_LAUNCHER_LOG_IDENTITY` / `INVALID_LAUNCHER_RECEIPT_QUERY`.
- **Canonical GĐ3 `bundle_id` formula**:
  `SHA-256(UTF-8("${device_key}|${date_vn}|${segment_id}|${content_sha256}"))` — lowercase 64-hex, `date_vn` = `yyyy-MM-dd`, `segment_id` stable per closed segment (e.g. `s1230`, `s2030`, `main`), `content_sha256` = lowercase 64-hex SHA-256 of immutable closed JSONL bytes.
- **Synthetic test vectors (for Java unit tests)**:
  - `device_key`: `1111111111111111111111111111111111111111111111111111111111111111`
  - `date_vn`: `2026-12-28`, `segment_id`: `s1230`
  - Vector A JSONL bytes: `{"ts":"2026-12-28T05:30:00Z","event":"boot"}\n`
    - `content_sha256`: `16391fff831cf15bff00bce68e368201fe86c5aa9181955653d8daa0192f75d6`
    - `bundle_id`: `fd2dbdfe35cb3f3b2478a0c23bebbb78a6926b00a47b88ee2cbe1fd22c7267b3`
  - Vector B JSONL bytes (same length, different event): `{"ts":"2026-12-28T05:30:00Z","event":"sync"}\n`
    - `content_sha256`: `94fd0bf5102b63cc107604f9a3b9c84e87fbe623b64716a76244fda5cc4c3f87`
    - `bundle_id`: `bebfd589422eb6e190ec7ee1d4a4792bb3bd4a57ade395a5d2cf4ae5aac0ca28`

### Invariants & Error Responses
- **Raw length validation**: `device_key`, `bundle_id`, `content_sha256` are validated on raw trimmed strings BEFORE any slicing (65+ char inputs with valid prefixes return `400`). Non-Launcher `runtime_log_buffer` rows retain `/^[a-f0-9]{32,64}$/` and original `received_at` retention.
- **No silent truncation**: `payload.events.length > 180` returns `400 { "error": "LAUNCHER_LOG_TOO_MANY_EVENTS", "max_events": 180 }`.
- **Rate limit**: 30 seconds per `device_key` → `429` with header `Retry-After: <1..30>` and body `{ "error": "LAUNCHER_LOG_RATE_LIMITED", "retry_after_seconds": <1..30> }`.
- **Upstream errors on `GET /status`**: DO/upstream 5xx or network error returns `503 { "status": "UNAVAILABLE", "error": "LAUNCHER_LOG_STATUS_UNAVAILABLE", "retryable": true }` (never false `404` that would trigger duplicate POST).
- **Idempotency & Conflict**: Re-uploading same `bundle_id` with identical immutable events/identity across auto→manual, clock regeneration, or post-OTA returns `200`/`202` idempotently. Same `bundle_id` with different content returns `409 LAUNCHER_LOG_BUNDLE_CONFLICT` (never overwrites).
- **Receipt Evidence (`GET /status`)** (preserves `status`, `archived`, `content_verified`, adds explicit evidence fields):
```json
{
  "status": "DRIVE_SYNCED",
  "archived": true,
  "content_verified": true,
  "client_hash_supplied": true,
  "stored_hash_present": true,
  "content_hash_state": "MATCHED",
  "drive_evidence": "DRIVE_SYNCED"
}
```
  - `content_hash_state`: `"MATCHED" | "MISMATCH" | "MISSING_STORED_HASH" | "UNCHECKED_CLIENT_HASH" | "NOT_FOUND"`.
  - `drive_evidence`: `"DRIVE_SYNCED"` only when BOTH non-empty `drive_file_id` AND non-empty `drive_synced_at` are persisted in DO; otherwise `"PENDING"`.
  - Wrong `device_key` always returns `404` (no cross-device receipt leakage).
- **Launcher-scoped Retention & Crash Recovery**: `prune()` preserves non-Launcher retention (`received_at < cutoff`), while for Launcher rows it NEVER prunes pending or partial receipts (missing/empty `drive_file_id` or `drive_synced_at`) and expires synced backlog receipts by `drive_synced_at < cutoff` (not old `received_at`). `readPendingRuntimeLogArchives` also selects partial receipts. Crash between Drive upload and `mark-drive` recovers via `findArchivedByIdentity(bundle:<id>)` without duplicating Drive files.

### GĐ3 Migration Rules
1. For legacy `.buffered`/`.conflict`/`.failed` files, query `GET /status` with legacy 32-hex `bundle_id` + `content_sha256` first.
2. If `DRIVE_SYNCED` + `archived=true` + `content_verified=true` → confirmed PASS, safe to clean local.
3. If `BUFFERED` + `content_hash_state="MATCHED"` → keep waiting/rechecking (do not re-POST or rehash).
4. If `MISSING_STORED_HASH` → reconcile via idempotent POST or safe fallback; never blindly rehash or delete unverified files.
5. Only mint a new 64-hex `bundle_id` once when transitioning a genuinely unarchived/colliding segment, persisting the old→new link in local metadata.

---

## 2. P0 · Owner B2 Thoát MNV Realtime

### Endpoints & WS Events
- `POST /api/agent/pda-manager/v1/force-return` (`mode: "server_immediate"` or omitted legacy mode)
- `POST /api/agent/pda-manager/v1/command-send` (`RECALL_LOAN`) & `POST /api/agent/pda-manager/v1/batch` (`operation: "recall"`)
- `POST /api/agent/pda-manager/v1/picker-revoke-outbox` (consumer/list/fence-ack) & `picker-revoke-config` (never auto-enabled)
- `POST /api/pda/manager/v1/sync` (accepts optional `session_ack_revision`, `closed_session_ack`), `command-ack`, `offline-journal`, `return-ack`
- WS invalidation hints pushed post-commit to `pdam:manager` and `pdam:device:<device_key>` (`{"type":"changed"}`); HTTP `sync` is authoritative fallback.

### Automatic Trigger & Recovery Call Chain (No Admin/Manager Polling)
- **Immediate post-commit**: `InventoryCore.fetch` (`service/src/core.ts`) → `handlePdaManagerRelay(state, request, pickerRevokeHooks())` (`service/src/pda-manager-relay.ts`) → after `transactionSync` commits & WS `changed` hints are pushed, `hasDuePickerRevokeWork()` → `processDuePickerRevokes()`:
  1. Short `transactionSync`: `dispatchPickerRevokes(..., { fence_deferred: true, respect_backoff: true })` executes Cloudflare DO-safe `UPDATE users ... RETURNING android_session_generation` (4-tuple CAS + reborrow guard even without generation change) → marks `FENCE_PENDING`, updates `pdam_device.state_rev`.
  2. Outside transaction: delivers Báo hàng 1291 realtime logout via `publishPickerSessionRevocation()` (`service/src/firestore-projection.ts`, patches Firestore `picker_session_controls/<firebase_uid>`) + best-effort `closeAndroidRealtime` (`/realtime/close-user`, `channel: "ANDROID"`) → marks `COMPLETED` (or retries `FENCE_PENDING` with exponential backoff + jitter up to 10 attempts → `FAILED_PERMANENT`). If Firebase SA env is absent, remains `FENCE_PENDING` (`FENCE_PUBLISHER_NOT_CONFIGURED`), never falsely `COMPLETED`.
- **Durable recovery**: `scheduleNextOperationalAlarm()` (`service/src/sla-automation.ts`) includes `nextPickerRevokeAlarmMs()` (`null` when empty → zero idle polling, preserves earlier SLA/meal/overdue alarms); `InventoryCore.alarm()` (`service/src/core.ts`) runs `processDuePickerRevokes()` before rescheduling.
- **Closure ACK contract (GĐ3)**:
  - `POST /api/pda/manager/v1/sync` response always returns `session_revision`, `session_synced_revision`, and `last_returned_session`.
  - Launcher acknowledges a server-closed session by sending BOTH `session_ack_revision` (exact positive current `session_revision`) AND non-empty `closed_session_ack` (exact `last_returned_session`) while idle on the same authenticated device:
```json
// Request (POST /api/pda/manager/v1/sync)
{ "session_ack_revision": 2, "closed_session_ack": "uuid-closed-session" }
// Response excerpt
{ "session": "", "session_revision": 2, "session_synced_revision": 2, "last_returned_session": "uuid-closed-session" }
```
  - Missing/empty/wrong `closed_session_ack` or stale `session_ack_revision` is ignored without error (legacy APK compat) and never sets `device_synced=true`.

### Invariants
- **Consistent Báo hàng 1291 revoke**: `force-return` (`server_immediate` and legacy), `RECALL_LOAN` (`admin-command-send` and `admin-batch-recall`), and Launcher `EXIT`/`HANDOVER` all pass `skipPickerRevoke=false` and enqueue `pdam_picker_revoke_outbox` inside the same `transactionSync` as session close/history/shift/asset update. Client `skipPickerRevoke` flags are ignored.
- **No parallel `RECALL_LOAN`**: `server_immediate` supersedes any `QUEUED`/`SENT`/`ACKED` `RECALL_LOAN` for the closed session.
- **Three separate outcomes**:
  - `server_closed: true` (Service DB committed; Picker revoke error never rolls back).
  - `device_synced: boolean` (`false` until Launcher sends exact `session_ack_revision` + `closed_session_ack`; stale ACK/journal never mutates a newer session).
  - `picker_revoke_status` + `picker_revoke` (live updates advance `pdam_device.state_rev` + WS `pdam:manager`; idempotent `force-return` replay returns cached receipt, live status comes from `sync`).
- **Bounded retry & re-borrow safety**: 4-tuple CAS (`UPDATE ... RETURNING`) + active same-device/employee loan & newer-binding guard (`SKIPPED_NEWER_SESSION` even if `android_session_generation` has not changed). `FAILED_RETRYABLE`/`FENCE_PENDING` caps at 10 attempts → `FAILED_PERMANENT`.
- **Verification boundary**: Code & unit/integration mocks verified locally; physical Báo hàng 1291 APK logout reception via Firestore `picker_session_controls` remains field proof in GĐ5.

Sample `force-return` (`server_immediate`) response:
```json
{
  "device_key": "1111...1111",
  "mode": "server_immediate",
  "returned": true,
  "server_closed": true,
  "device_synced": false,
  "closed_session": "uuid-session",
  "closed_employee": "NV101",
  "loan_rev": 2,
  "session_revision": 2,
  "picker_revoke_status": "PENDING",
  "picker_revoke": {
    "outbox_id": "uuid-outbox",
    "idempotency_key": "pdam-exit:v1:...",
    "status": "PENDING",
    "attempts": 0,
    "last_error": "",
    "dispatched_at": 0
  },
  "state_rev": 15
}
```

---

## 3. Notice Projection (Unread Blink Support)

- `safeDevice` in `POST /api/agent/pda-manager/v1/sync` now includes `notice_summary`:
```json
"notice_summary": {
  "unread_count": 2,
  "latest_unread_message_id": "11111111-1111-4111-8111-111111111102",
  "latest_unread_created_at": 1798500000000,
  "latest_unread_expires_at": 1798501800000,
  "latest_unread_status": "DISPLAYED",
  "unread_message_ids": ["...1102", "...1101"]
}
```
- `notice-send`, `notice-revoke`, and `notice-ack` advance `pdam_device.state_rev` for affected `device_key`s so Manager delta `sync` receives updated `notice_summary` immediately on WS hint without per-row API polling.
- **READ vs SHOWN**: Only `dismissed_at > 0` (true `READ`), `revoked_at > 0`, or `now >= expires_at` removes a notice from `unread_count`. `DELIVERED_UNREPORTED`, `FALLBACK_NOTIFIED`, `DEFERRED_BLOCKED`, and `DISPLAYED` remain unread.
- **GĐ4 UI rule**: Double-click mutes ONLY the current unread set locally (e.g. recording `muted_unread_ids = unread_message_ids` / `muted_latest_id = latest_unread_message_id`, never sending fake `READ` or revoking). Any newly added message ID not in the muted set re-enables blink; expired entries are pruned locally using `latest_unread_expires_at` and server-side on next sync without any per-row network request.

---

## 4. Handoff to GĐ3 & GĐ4

- **GĐ3 (Android APK)**:
  - Implement 64-hex `bundle_id`, migration lookup (`GET /status` before re-POST), `Retry-After` + backoff/jitter, post-window backlog drain.
  - Send `session_ack_revision` + `closed_session_ack` on `device sync` after applying server-closed session; never let stale journal reopen closed session.
  - Note: Do NOT assume Android can always distinguish external suspension authority without verifying API behavior on real devices; do NOT remove EXE 8-digit OTP without explicit Owner C1 scope.
- **GĐ4 (Manager Rust/egui)**:
  - Default Manager exit MNV to `mode: "server_immediate"`, display separate `server_closed` / `device_synced` / `picker_revoke_status`.
  - Consume `device.notice_summary` from delta `sync` for per-PDA blink & local double-click mute.
