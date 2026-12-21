# PDA backend spec 0-15 contract (candidate)

Status: **CANDIDATE_SPEC_LOCKED_BACKEND_V2 source contract** (V1 compatibility retained). This document records the backend behaviour implemented in the current candidate; it is not a deployment or Owner-PASS record. Line 4 of `ops/project-state.json` and `ops/project-scope.json` remain the canonical release state.

## Scope

- Source: `service/src/pda-manager-relay.ts`, `service/src/core.ts` (PDA socket hook only), `service/src/index.ts` (PDA route allow-list only), `service/src/privileged-auth-core.ts`, `service/src/privileged-auth.ts`, `service/src/google-mail.ts`.
- Tests: `service/tests/pda-manager-relay.test.mjs`.
- All additions to admin/device payloads are additive. The original Manager readback contract remains exact: `kpi_snapshot.values` has only `available`, `borrowed`, `broken`, `damaged`, `locked`, `pending_approval`, `pending_repair`, `total`; `revision === state_cursor`; `as_of` is an integer. New readback fields are siblings, not replacements. `kpi_v2` is the V2 sibling and does not change `stats` or the legacy eight-key snapshot.
- No change is made to launcher update policy files for PR #1034, to `ops/project-state.json`, `ops/project-scope.json`, relay-agent, D172, or the production release gate.

## Contract checklist (spec 0-15)

### 0. Seven device lifecycle states

`safeDevice()` and device `sync` expose `lifecycle` with exactly one of:

`AVAILABLE`, `BORROWED`, `PENDING_RETURN`, `PENDING_REPAIR`, `PENDING_APPROVAL`, `LOCKED`, `RETIRED`.

Derivation order: tombstone (`RETIRED`) -> pending reapproval or delete request (`PENDING_APPROVAL`) -> active repair intent (`PENDING_REPAIR`) -> active timed lock (`LOCKED`) -> return pending (`PENDING_RETURN`) -> active session (`BORROWED`) -> `AVAILABLE`.

### 1. Online/offline connectivity

Device `sync` updates `last_sync_at`; each safe device carries `last_sync_at`, `connectivity` (`ONLINE`/`OFFLINE`), `online`, and `offline_after_ms` (`1800000`, 30 minutes). Admin `sync` adds a top-level `connectivity` summary with `as_of`, `threshold_ms`, `online`, `offline`, `truncated`, and per-device entries. An offline device is one whose last sync is absent or older than 30 minutes.

### 2. Damaged and pending-repair are separate

Condition state is `INTACT`, `SCREEN_BROKEN`, or `DAMAGED`, with legacy `broken`/`damaged` booleans retained. `condition-review` and device `condition-update` expose `condition_state` and `review_required`; the audit table carries the normalized `condition_state`. `DAMAGED` alone does not create `PENDING_REPAIR`; that lifecycle requires an active repair intent. KPI `damaged` and `pending_repair` remain separate. **V2:** the old `PDA_ACTIVE_LOAN_CANNOT_DAMAGE` guard is removed: `SCREEN_BROKEN` and `DAMAGED` may be recorded while the device is borrowed. A borrowed device moving to `DAMAGED` (or a repair intent being requested on a borrowed device) now creates a conditional `RECALL_LOAN` command instead of rejecting the condition. Legacy broken/damaged condition rows remain migrated with `review_required` for owner review.

### 3. Manual assets, no fake device key, auto-merge

Admin `add-asset` stores a manual asset in `pdam_manual_asset` from an explicit serial and explicit `condition_state`/`condition`. It never invents a `device_key` or a fake device-credential row. Manual rows expose `device_key: ""`, `borrow_locked: true`, `handover_locked: true`, and `enroll_required: true` until merged; `manual-assets` lists them and reports `unmerged`. A duplicate serial is rejected. On enrollment/approval (`enroll`, both `approve-device` branches, and `setup/redeem`) the matching manual asset is merged exactly once, its condition is applied to the real device, and the row records `device_key` and `merged_at`. A manual-only asset has no device credential, so device-authenticated borrow/handover cannot target it before merge.

### 4. Charge event idempotency

Device `charge-event` and device `sync` with `charge_events` accept a bounded batch. Events are deduplicated by event id and by `(device_key, event_time, charging)`; a conflicting reuse of an event id is `409 CHARGE_EVENT_CONFLICT`. Duplicate events do not increment `state_rev`. The result reports `accepted`, `duplicates`, `charging`, `charging_at`, and `last_sync_at`; device state and readback expose boolean `charging` and `charging_at`.

### 5. Server-side forced completion, reason/revision/idempotency, audit

Admin operations:

- `force-return`: requires `reason`, `expected_revision`, and `idempotency_key`; closes an active loan, writes the returned loan event and clears the session; idle replay is safe.
- `force-recall`: requires the same fields; closes an active loan if present and creates pending reapproval plus a reapproval capability; returns `reapproval_pending`.
- `soft-delete`: additionally requires owner maintenance authentication; requires the same fields; finalizes deletion into a tombstone (`pdam_device_deleted`) with reason, audit entry, and revoked old credential. `soft-delete` is allowed while reapproval is pending so an owner can finish recovery.

Replaying the same idempotency key with the same request returns the stored response without another state change. Reusing the key with a different request or actor returns `409 IDEMPOTENCY_CONFLICT`. `audit-list` exposes the audit trail (`actor`, `action`, `reason`, expected/result revisions, idempotency key, detail). Return/recall/delete increment `session_revision`; old credentials cannot continue after deletion.

### 6. Launcher handover and revocation

Admin `launcher-handover` and `launcher-revoke` require owner maintenance authentication, idle device, `reason`, `expected_revision`, and `idempotency_key`. They reuse `maintenance-request` to issue a launcher-owner revoke, record handover metadata (`launcher_handover_at`, `launcher_handover_by`), bump `session_revision`, and write an audit entry.

### 7. Per-PDA policy exceptions and affected count

Per-device rules remain scoped by device key. `policy-preview` returns the global rule plus `total_devices`, `exception_devices`, `rule_exception_devices` (for a supplied package/cert), `affected_count`, and the exception list. Admin `sync` adds top-level `policy_exceptions` and `manual_assets`; the KPI snapshot keeps its original eight keys.

### 8. Fixed-password Manager login

`POST /api/pda-manager/auth/login` accepts the existing Manager username or employee code and fixed password, verifies active role eligibility, and issues an independent Manager session. It does not activate a Web/Android/Agent interactive session, reuse their tokens, or mutate `*_session_generation`.

### 9. Pre-login authenticated code route

`POST /api/pda-manager/auth/code` and `POST /api/pda-manager/auth/resend` are pre-login routes (no Bearer required). They resolve only active eligible Managers, return generic credential failures, and issue the one-time email code through the email-bound flow. Successful responses include `correlation_id`, `delivery {channel,status}`, `delivery_status`, `cooldown_seconds`, and `resend`.

### 10. Any-role borrow and PICKER-only Session Link

Borrow/return/ack use device credentials and an employee code. Any active non-Picker user may borrow and receive `session_link_allowed: false`; only `PICKER` users may use Session Link. Borrow writes no Launcher user token and does not change user session generations.

### 11. OTP resend timing and replacement

One-time code issuance has a 60-second cooldown (`ISSUE_COOLDOWN`, HTTP 429 with `cooldown_seconds` and retry-after) and repeats the same correlation id. After the cooldown, a new request replaces the previous code; the old code is invalid and the new code is the only accepted one. No `409 code_pending_until_consumed` block remains. `bypass_cooldown` is internal-only and is not exposed to clients.

### 12. Delivery metadata, correlation and no OTP logging

Code issuance returns the actual delivery channel/status and provider message id where available. `sendProjectEmail` reports `cloudflare_email` or `gmail` after a confirmed provider send. Email failure cancels the issued code and returns a failure with a correlation id rather than claiming success. OTP values are not included in API responses or logs; responses use generic errors and correlation ids.

### 13. EXE window-lock recovery endpoints

Launcher password recovery endpoints are:

- `GET /api/launcher/password/status?device_key=<key>`
- `POST /api/launcher/password/verify` with `{device_key, code}`
- `POST /api/launcher/password/reset` with `{device_key}`

Every route checks the authoritative PDA registry before any password state is read or changed; an unregistered device is rejected. The core stores the daily/reset four-digit code as a server-side secret: status/verify/reset responses never return the code. Reset is rate-limited (`reset_cooldown`), and verify applies the failed-attempt block. The Launcher does not receive or bypass a local fixed password through these routes.

Manager OTP login remains `POST /api/pda-manager/auth/totp-login` with its existing six-digit code and role checks; `totp-begin`/`totp-confirm` remain the enrollment flow.

### 14. Compatibility, legacy flags and readback independence

Existing opt-in fields remain compatible: `delete_v1`, `reapproval_v1`, `delete_supported`, `delete_pending`, `reapproval_supported`, `telemetry_v1`, launcher update `required` flags, and the `0.4.9`/`0.4.10` optional defaults. A Manager that does not use newer admin payload fields still receives the original device fields. Readback checks and their eight-key `kpi_snapshot` assertion are unchanged by condition, connectivity, manual-asset, charge, or audit additions.

### 15. OTA comparison with PR #1034

Current launcher policy defaults `required` to `false` and pins `0.4.9`/`0.4.10` as optional. PR #1034 (`fix/pda-optional-field-test-ota`, head `c1925c79`, OPEN) permits a signed field-test release as OPTIONAL under an explicit authenticated ROOT revision-checked activation, with no force-update and no automatic policy writes. This backend candidate does not modify that policy, PR #1034, or the official 0.4.7 activation state; the two changes should be compared separately and neither releases the other.

## V2 additions (B2 backend realtime)

### V2.1 Display condition, mutually exclusive status and KPI v2

- Tình trạng máy (`condition_state`) has exactly `INTACT`, `SCREEN_BROKEN`, `DAMAGED`; labels are `Nguyên vẹn`, `Vỡ màn hình`, `Hư hỏng` (`condition_label`).
- Trạng thái (`status`) has exactly `PENDING_APPROVAL`, `AVAILABLE`, `IN_USE`, `DAMAGED`, `IN_REPAIR`; labels are `Chờ duyệt`, `Khả dụng`, `Đang mượn`, `Hư hỏng`, `Gửi sửa chữa` (`status_label`). Precedence: pending reapproval/delete request -> active repair intent (`IN_REPAIR`) -> condition `DAMAGED` -> active session or `return_pending` (`IN_USE`) -> `AVAILABLE`.
- `safeDevice()` and device `sync` expose `status`, `status_label`, and `condition_label`. The legacy seven-value `lifecycle` and legacy `broken`/`damaged` booleans remain present and unchanged in meaning.
- Admin `sync` adds sibling `kpi_v2`: `{as_of,total,available,in_use,damaged,in_repair,pending_approval,online,offline,locked,screen_broken,truncated,formula,labels}`. `total = available + in_use + damaged + in_repair`; `pending_approval`, `online`/`offline`, `locked`, and `screen_broken` are separate counters and are not added to `total`. `labels` carries the condition and status maps. Legacy `stats` and `kpi_snapshot.values` keep their exact eight keys.
- `SCREEN_BROKEN` is allowed while borrowed and does not create a recall. `DAMAGED` while borrowed and repair requests with an active loan return a conditional `RECALL_LOAN` (`recall_command` on `condition-review` / `condition-update`); admin repair and forced recall supersede open recall commands when the loan closes.

### V2.2 Command transport and ACK states

Command state is stored separately from device status: `QUEUED`, `SENT`, `ACKED`, `EXECUTED`, `FAILED`, `EXPIRED`, `SUPERSEDED`. The device transport is:

- Admin `POST command-send` with `{device_key, command_type, reason, expected_loan_session_id?, expected_revision?, lock_mode?, idempotency_key?, ttl_minutes?, expires_at?}`. Supported command types are `LOCK_DEVICE`, `SECURITY_LOCK`, `RECALL_LOAN`; `REASSIGN_REVOKE_LOCK` is created only by `reassign`. Replaying the same key and request returns the original command with `duplicate: true`; reusing the key with a different request returns `409 IDEMPOTENCY_CONFLICT`.
- Admin `POST command-status` with `command_id` or `device_key` returns command view(s), including `revision`/`expected_revision`, `expected_loan_session_id`, `lock_mode`, `lock_level`, timestamps, `error_code`, and `result`.
- Device `POST commands` returns `commands` (including `ACKED` commands that still need a result) and `security_lock_pending`. While an active `SECURITY_LOCK` exists only that command is returned; other commands stay `QUEUED`.
- Device `POST command-ack` takes `{command_id, stage: "ACK"|"RESULT", observed_loan_session_id?, observed_revision?, outcome?, lock_level?, error_code?, result?}`. Conditional commands (`LOCK_DEVICE`, `RECALL_LOAN`, `REASSIGN_REVOKE_LOCK`) fail with `CONDITION_MISMATCH` if the observed session/revision does not match. Only `SECURITY_LOCK` is unconditional. Lock outcomes use `FULL_DO`, `LIMITED_OVERLAY`, or `FAILED`; `EXECUTED` with `lock_level: "FAILED"` is rejected as `LOCK_LEVEL_REQUIRES_FAILED_OUTCOME`. Executing a matching `RECALL_LOAN` closes the server loan and writes the returned event.
- Admin `POST batch` supports `{operation: "notice"|"recall"|"lock", device_keys: [1..100], ...}`. Notice reuses the existing all-or-nothing notice-send semantics; recall derives per-device forced-recall keys from `idempotency_key`; lock creates one `LOCK_DEVICE` or `SECURITY_LOCK` per device. Recall/lock return per-target `ok`, `status`, and command data where applicable; unknown devices are reported per target. Lock replay with a changed request returns `IDEMPOTENCY_CONFLICT` per target.

### V2.3 Atomic forced reassign and time-limited multi-device grant

- Admin `POST reassign` requires `from_device_key`, `to_device_key`, `reason`, `idempotency_key`, optional `expected_revision` (`from` state revision) and `to_expected_revision`. In the caller's single admin `transactionSync` it revokes the old loan link, allocates the target PDA/session/event, and creates exactly one conditional `REASSIGN_REVOKE_LOCK` command tied to the old `expected_loan_session_id` and loan revision. It is rejected without partial state changes if either device is reapproval-pending, the source has no active loan, the target is not idle/damaged/maintenance/locked, or the expected revisions differ. Replaying the same idempotency key returns the stored response.
- `limit` keeps legacy behavior. A legacy `limit` above 1 now also writes a time-limited `pdam_multi_device_grant`; explicit `multi-device-grant` requires an active employee, `max_devices` 2..100, `reason`, and a bounded expiry (`expires_at` or `ttl_minutes`; default 24h, maximum 30 days). `multi-device-revoke` removes the grant. Grant/revoke are audited (`multi-device-grant` / `multi-device-revoke`); borrow enforces the active grant limit and defaults to 1 device per employee.

### V2.4 OfflineSessionJournal and reconnect priority

Device `POST offline-journal` accepts `entries` (1..100) of `EXIT` or `HANDOVER` with `entry_id`, `sequence`, `at`, `session`, `employee_code`, and for `HANDOVER` `next_employee_code` plus required `next_session`. Admin `POST offline-journal` lists entries (optionally `device_key`, `pending_only`); admin `POST offline-journal-resolve` retries pending entries for a device in sequence order.

- Reconnect priority is: (1) active `SECURITY_LOCK` -> (2) flush `OfflineSessionJournal` -> (3) other pending commands. A device `offline-journal` request is rejected with `SECURITY_LOCK_PRIORITY` while a security lock is active; device `sync`/`commands` with `journal_pending: true` defers non-security commands and returns `deferred_commands: true`.
- Each entry is idempotent by `(device_key, entry_id)` and payload hash. Same entry + same payload returns the stored result (`duplicate: true`); different payload is `409 JOURNAL_ENTRY_CONFLICT`. Unknown/disabled/ambiguous employee codes (including handover targets) store `PENDING_RECONCILIATION` with `pending_reconciliation: true` and stop applying later chain entries until resolved. `HANDOVER` closes the old session and opens the next session with the same PDA; `EXIT` closes the session. Server sessions, loan events, and state revisions are written only when the entry applies. OTP challenge verification and device-local `used_otps` replay storage belong to the Launcher B3 contract; the backend prevents journal-entry replay through entry ids and payload hashes.

### V2.5 WebSocket hibernation, disconnect event, battery flush and socket sweep

- Admin and device sockets keep their existing tags (`pdam:manager`, `pdam:device`, `pdam:device:<key>`) and the `ping`/`pong` AutoResponse pair (clients ping on a 30s cadence). Daemon/DO attachment is upgraded additively to `{pdam:true,expires,schema_version:2,role:"manager"|"device",device_key,connection_generation,connected_at,last_message_at,battery_snapshot,battery_revision,battery_dirty}`. Legacy `{pdam:true,expires}` attachments remain readable.
- Device socket close emits `{"type":"device_disconnecting",device_key,connection_generation,disconnected_at}` to manager sockets, records `last_disconnected_at`, and flushes battery only from a dirty attachment whose `battery_revision` is newer than SQLite and whose `connection_generation` is not older than the stored device generation. Older sockets cannot overwrite a newer connection. `ChargeEvents` and their idempotency remain unchanged.
- Zombie sockets are closed with code `1001` when no connection message or AutoResponse timestamp is newer than 120 seconds. The sweep is throttled to once per 30 seconds using `pdam_ws_meta`; it runs on admin `register`, admin `sync`, a fresh Manager socket connection, and admin `sweep`. No alarm is scheduled or deleted, and D070 SLA alarms are not touched.
- Device socket messages accept `{"type":"battery",battery_pct,charging,at,revision}` (integer 0..100, boolean charging) and `ping`; manager hints remain one-way `{"type":"changed"}` notifications. Battery values are only flushed to SQLite on close, guarded by revision and generation. HTTP fallback fields remain unchanged; `NightSyncPolicy` remains a client scheduling policy and no D070 alarm/route is altered.

## Endpoint summary

| Surface | Endpoint / operation |
| --- | --- |
| Manager auth | `POST /api/pda-manager/auth/login`, `code`, `resend`, `totp-login`, `totp-begin`, `totp-confirm`, `condition-update`, `logout`, `restore`, `forget` |
| Device | `POST /api/pda/manager/v1/sync`, `charge-event`, `borrow`, `return-ack`, `conflict-ack`, `maintenance-*`, `notice-ack`, `apk-*`, `command-ack`, `offline-journal`, `commands` |
| Admin | `POST /api/agent/pda-manager/v1/{manual-assets,add-asset,policy-preview,condition-review,force-return,force-recall,soft-delete,launcher-handover,launcher-revoke,audit-list,delete-device,batch,reassign,sweep,command-send,command-status,multi-device-grant,multi-device-revoke,offline-journal,offline-journal-resolve,...}` |
| Launcher password | `GET /api/launcher/password/status`, `POST /api/launcher/password/verify`, `POST /api/launcher/password/reset` |
| Setup | `POST /api/pda-manager/setup/request`, `POST /api/pda-manager/setup/redeem` |

## Verification and boundaries

- Local relay suite: `node --test service/tests/pda-manager-relay.test.mjs` -> 57/57 passing (51 V1 regression tests plus B2 contract tests for display status/KPI, command states/lock levels, atomic reassign/multi-device grant, batch/offline journal, and WebSocket/battery/sweep behaviour).
- Local typecheck: `npm --prefix service run typecheck` (`tsc --noEmit`) -> exit 0.
- B2 is a source candidate on branch `feat/pda-v2-b2-backend-realtime`; no production deploy, no Owner PASS, no OTA policy mutation, and no forbidden project-state/scope/D172/D173 edit is part of this candidate. Existing `apk-*` routes remain unchanged.
- No production deploy, no Owner PASS, no OTA policy mutation, and no forbidden project-state/scope edit is part of this candidate.
