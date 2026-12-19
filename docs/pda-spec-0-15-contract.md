# PDA backend spec 0-15 contract (candidate)

Status: **CANDIDATE_SPEC_LOCKED_BACKEND_V1 source contract**. This document records the backend behaviour implemented in the current candidate; it is not a deployment or Owner-PASS record. Line 4 of `ops/project-state.json` and `ops/project-scope.json` remain the canonical release state.

## Scope

- Source: `service/src/pda-manager-relay.ts`, `service/src/index.ts`, `service/src/privileged-auth-core.ts`, `service/src/privileged-auth.ts`, `service/src/google-mail.ts`.
- Tests: `service/tests/pda-manager-relay.test.mjs`.
- All additions to admin/device payloads are additive. The original Manager readback contract remains exact: `kpi_snapshot.values` has only `available`, `borrowed`, `broken`, `damaged`, `locked`, `pending_approval`, `pending_repair`, `total`; `revision === state_cursor`; `as_of` is an integer. New readback fields are siblings, not replacements.
- No change is made to launcher update policy files for PR #1034, to `ops/project-state.json`, `ops/project-scope.json`, relay-agent, D172, or the production release gate.

## Contract checklist (spec 0-15)

### 0. Seven device lifecycle states

`safeDevice()` and device `sync` expose `lifecycle` with exactly one of:

`AVAILABLE`, `BORROWED`, `PENDING_RETURN`, `PENDING_REPAIR`, `PENDING_APPROVAL`, `LOCKED`, `RETIRED`.

Derivation order: tombstone (`RETIRED`) -> pending reapproval or delete request (`PENDING_APPROVAL`) -> active repair intent (`PENDING_REPAIR`) -> active timed lock (`LOCKED`) -> return pending (`PENDING_RETURN`) -> active session (`BORROWED`) -> `AVAILABLE`.

### 1. Online/offline connectivity

Device `sync` updates `last_sync_at`; each safe device carries `last_sync_at`, `connectivity` (`ONLINE`/`OFFLINE`), `online`, and `offline_after_ms` (`1800000`, 30 minutes). Admin `sync` adds a top-level `connectivity` summary with `as_of`, `threshold_ms`, `online`, `offline`, `truncated`, and per-device entries. An offline device is one whose last sync is absent or older than 30 minutes.

### 2. Damaged and pending-repair are separate

Condition state is `INTACT`, `SCREEN_BROKEN`, or `DAMAGED`, with legacy `broken`/`damaged` booleans retained. `condition-review` and device `condition-update` expose `condition_state` and `review_required`; the audit table carries the normalized `condition_state`. `DAMAGED` alone does not create `PENDING_REPAIR`; that lifecycle requires an active repair intent. KPI `damaged` and `pending_repair` remain separate. Marking a device damaged while it has an active loan is rejected with `PDA_ACTIVE_LOAN_CANNOT_DAMAGE`. Legacy broken/damaged condition rows are migrated with `review_required` for owner review.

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

## Endpoint summary

| Surface | Endpoint / operation |
| --- | --- |
| Manager auth | `POST /api/pda-manager/auth/login`, `code`, `resend`, `totp-login`, `totp-begin`, `totp-confirm`, `condition-update`, `logout`, `restore`, `forget` |
| Device | `POST /api/pda/manager/v1/sync`, `charge-event`, `borrow`, `return-ack`, `conflict-ack`, `maintenance-*`, `notice-ack`, `apk-*` |
| Admin | `POST /api/agent/pda-manager/v1/{manual-assets,add-asset,policy-preview,condition-review,force-return,force-recall,soft-delete,launcher-handover,launcher-revoke,audit-list,delete-device,...}` |
| Launcher password | `GET /api/launcher/password/status`, `POST /api/launcher/password/verify`, `POST /api/launcher/password/reset` |
| Setup | `POST /api/pda-manager/setup/request`, `POST /api/pda-manager/setup/redeem` |

## Verification and boundaries

- Local relay suite: `node --test --test-isolation=none service/tests/pda-manager-relay.test.mjs` -> 51/51 passing in-process (including the new condition/connectivity/charge/manual-asset, forced-operation/idempotency/audit, policy-preview/KPI, and launcher-password recovery tests).
- Local typecheck: `service/node_modules/.bin/tsc --noEmit` -> exit 0.
- No production deploy, no Owner PASS, no OTA policy mutation, and no forbidden project-state/scope edit is part of this candidate.
