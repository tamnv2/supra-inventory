# PDA/Manager V2.1 — LOCKED WIRE SPEC + CONTRACT

> **STATUS:** `LOCKED-READ-ONLY` (STEP 1A-FIX). This contract is grounded in the
> source pinned below. It documents the existing 0.4.13 / 1.0.16 wire and the
> forward-compatible V2.1 names; it does not authorize a runtime or release change.
>
> **FORBIDDEN ZONES:** no edits under `service/src/`, `app/`, `setup/`,
> `manager/`, or `obpp1291/` were made by this workstream.

## 0. Baseline anchors and version identity

| Repo | Branch | Source baseline |
|---|---|---|
| `supra-inventory` | `feat/v21-contract` | `f1c295562` |
| `supra-pda-launcher` | `feat/v21-contract` | `2eaea94` |

The source baseline is the exact code read for this lock. The contract tree is
mirrored byte-for-byte into both repositories; `contract-manifest.json` records
its per-file SHA-256 table.

| Component | Actual version represented | Contract note |
|---|---:|---|
| PDA launcher | `0.4.13` | Java launcher wire below is real; no speculative 0.4.14 behavior is claimed. |
| PDA Manager | `1.0.16` | Rust Manager uses the existing `/api/pda-manager` relay. |
| Backend relay | existing Worker / InventoryCore | Durable Object SQLite is authoritative for PDA Manager state. |

## 1. §REAL — public route, identity, and authentication

### 1.1 Route family

`service/src/pda-manager-relay.ts` matches these internal paths:

```
POST /pda-manager/v1/{admin|device|auth|setup}/{operation}
GET  /pda-manager/v1/{admin|device}/{events}   (WebSocket upgrade)
```

The Worker mounts this handler under the public `/api` prefix. Therefore the
launcher and Manager use `https://inventory.supra.cc.cd/api/pda-manager/...`.
`ManagedRelay.java:16` uses `.../api/pda/manager/v1/` for the older device relay
surface; the manager Rust client uses `.../api/agent/pda-manager/v1/` for its
admin operations. These are existing compatibility surfaces and are not
interchangeable route names.

### 1.2 Device enrollment

`setup/request` accepts a 64-hex `device_key` and 64-hex device token, stores
only the token digest in `pdam_pending_device`, and returns `{approved:false}`
until an authenticated Manager approves the exact credential fingerprint.
`setup/redeem` requires a server-issued 64-hex ticket, device key and credential
hash, verifies registry serial/model, rejects serial/key conflicts, and then
creates or repairs `pdam_device`. A revoked credential is permanently rejected.

`ManagedRelay.java:45-74` sends JSON over HTTPS with device headers and rejects
non-200 responses; credential revocation causes local cleanup. The Manager Rust
client rejects non-HTTPS/redirect responses, validates bounded JSON, and stores
its opaque session only through its DPAPI-backed store.

### 1.3 Manager role and session

`pdaManagerRoleAllowed` allows only active `ADMIN`, `PICKPACK_ADMIN`, or `ROOT`
rows whose effective and base roles are manager-eligible. `resolveManagerLogin`
uses deterministic user-id/employee-code matching and returns null for same-priority
ambiguity. Manager auth is under `auth/`: login, TOTP enrollment/confirmation,
business proof, session create/check/revoke, remember-token restore/forget.
Sessions expire after 12 hours; remember grants expire after 30 days.

## 2. §REAL — actual `pdam_*` persistence

`pda-manager-relay.ts:89-197` creates the following authoritative groups:

- `pdam_meta(policy_rev, state_rev, event_seq)`;
- device/loan/policy/event: `pdam_device`, `pdam_policy`, `pdam_events`,
  `pdam_employee_limit`, `pdam_multi_device_grant`;
- Manager auth: `pdam_managers`, `pdam_totp`, `pdam_totp_pending`,
  `pdam_totp_attempt`, `pdam_business_step`, `pdam_auth_session`,
  `pdam_remember`, `pdam_remember_access`, `pdam_fleet_key`;
- enrollment/recovery: `pdam_setup_ticket`, `pdam_pending_device`,
  `pdam_reapproval`, `pdam_reapproval_cap`, `pdam_device_deleted`,
  `pdam_delete_cap`, `pdam_delete_request`, `pdam_delete_receipt`;
- operation/condition/history: `pdam_condition`, `pdam_condition_audit`,
  `pdam_history_archive`, `pdam_history_migration`, `pdam_manual_asset`,
  `pdam_manual_projection`, `pdam_admin_audit`, `pdam_idempotency`;
- realtime/telemetry/notifications: `pdam_ws_meta`, `pdam_ws_state`,
  `pdam_telemetry_v1`, `pdam_timed_lock`, `pdam_notice`,
  `pdam_notice_target`, `pdam_charge_event`;
- commands/maintenance/update: `pdam_command`, `pdam_owner_maintenance`,
  `pdam_repair_intent`, `pdam_apk`, `pdam_apk_chunk`, `pdam_apk_target`,
  `pdam_apk_remove_target`, `pdam_apk_delivery`,
  `pdam_apk_delivery_target`.

`pdam_device` uses `state_rev` for snapshot CAS/delta ordering and `loan_rev`
for the loan event chain. It stores `session`, employee display fields,
`return_pending`, conflict markers, app/policy cursors, last contact, charging,
and session revision. `pdam_condition` is the real condition model:
`INTACT | SCREEN_BROKEN | DAMAGED`, with legacy booleans retained and
`review_required`.

## 3. §REAL — command and realtime wire

### 3.1 Backend command tokens

The backend `command-send` operation accepts exactly:

```
LOCK_DEVICE
SECURITY_LOCK
RECALL_LOAN
```

`REASSIGN_REVOKE_LOCK` is created internally by the atomic `reassign` operation
and is delivered to the old device. `command-status` returns a monotonic command
view with `QUEUED | SENT | ACKED | EXECUTED | FAILED | EXPIRED | SUPERSEDED`.
`lock_level` is `FULL_DO | LIMITED_OVERLAY | FAILED`.

`SECURITY_LOCK` is unconditional. `LOCK_DEVICE` and `RECALL_LOAN` carry
`expected_loan_session_id` and `expected_revision`; stale conditions fail closed.
`RECALL_LOAN` revokes only the stale local loan and does not lock the device.
`REASSIGN_REVOKE_LOCK` is the atomic old-session revoke + new-device allocation
path. There is no backend `UNLOCK_DEVICE` command token: Manager `unlock` calls
`timed-lock` with `minutes: 0` (`manager/src/v2_contract.rs:213-216`).

### 3.2 Launcher command normalization and receipts

`V2Commands.java:15-37` accepts the compatibility input names
`LOCK_DEVICE`/`UNLOCK_DEVICE`, normalizes them to local `LOCK`/`UNLOCK`, and
also supports `SECURITY_LOCK`, `REASSIGN_REVOKE_LOCK`, `RECALL_LOAN`, and
`NOTICE`. It emits an ACK before execution, re-reads the durable state after
ACK, checks session/revision atomically, persists a recall result in the same
commit as local session deletion, and replays the committed result idempotently.

### 3.3 WebSocket

`/pda-manager/v1/admin/events` and `/device/events` are authenticated WebSocket
upgrades. Device sockets carry a connection generation and emit `device_battery`
only for a newer battery revision; close emits `device_disconnecting` and flushes
only a current-generation, credential-valid dirty snapshot. Manager sockets get
`{type:"connected"}` and change hints `{type:"changed"}`. HTTP sync remains the
reconciliation authority.

## 4. §REAL — device sync, history, policy, notice and condition wire

`device/sync` returns bounded event/device pages, `state_cursor`, `policy_rev`,
optional policy, `history_floor`, `history_gap`, `more`, `stats`, `kpi_snapshot`,
`kpi_v2`, connectivity, policy exceptions and manual-asset counts. It refuses a
cursor below zero or beyond `state_rev`; deletion/manual-asset deltas require
`delete_v1=true`. `ack` advances only within the delivered event range.

Policy rows are `{device_key, package_name, cert_hash, allowed}` with `allowed`
0/1. The backend preserves the independent policy cursor and validates duplicate
rules. `policy-preview` returns actual fleet exception counts; it is not the
fictional `POLICY_PREVIEW` response from the earlier draft.

`notice-send` accepts a UUID message id, 1–500-character text, 1–1440 minute TTL,
and 1–1000 unique device keys. Android `NoticeInbox.java:30-87` validates the
same message id/text/remaining lifetime, persists per-device display/dismiss
stages, and flushes `notice-ack` receipts after reconnect.

`condition-review` / authenticated `auth/condition-update` use
`INTACT | SCREEN_BROKEN | DAMAGED`. Every condition write bumps `state_rev` and
writes `pdam_condition_audit`; a DAMAGED active loan creates a conditional
recall. Damaged idle devices project as `PENDING_REPAIR`, while screen-broken is
condition-only and does not itself block an active loan.

## 5. §REAL — OTP, offline journal, access guard and UI

### 5.1 `AdminOtp.java` and `offline_otp.rs`

`AdminOtp.java:18-139` is the actual Manager/PDA privileged OTP:

- 6 decimal digits, 30-second steps, ±2 steps;
- normal verification accepts the fleet HMAC-SHA256 TOTP and the authenticator
  TOTP derived from `HMAC-SHA256(fleet_key, "SUPRA-PDA-AUTHENTICATOR-FLEET-V1")`
  and then calculated with HMAC-SHA1;
- a trusted server epoch is anchored to `SystemClock.elapsedRealtime()` and the
  same boot count; no trusted anchor means normal TOTP is not accepted;
- accepted steps are strictly greater than `last_step`; three failures impose a
  five-minute elapsed-time lock;
- recovery mode uses a persisted random 4-digit challenge and returns a **6-digit**
  HMAC-SHA256 code over `SUPRA-PDA-ADMIN-RECOVERY-V2\n<device_key>\n<challenge>`.

`manager/src/offline_otp.rs:21-45` implements the same 6-digit TOTP pair and
replay fence. Its separate `exit_response` is the offline employee/session code:
`OfflineUnlockCode.java:22-59` uses an unpredictable 16-digit challenge and
HMAC-SHA256 over `SUPRA-PDA-UNLOCK-V1\n<device_key>\n<challenge>\n<employee>`;
it returns an 8-digit code. The Manager binds one challenge to one employee and
stores only digests of consumed codes (cap 200).

The previous spec's REC4/REC6, RFC4226-only HMAC-SHA256 claim, secret-in-response
provision flow, and `otp_provision` names are not present in these sources and
are removed from the real-wire claim. `otp-vectors.json` retains the legacy
`totp` and `offline_exit` data for 0.4.13 compatibility and adds separately named
vectors for the V2.1 per-device contract and the running Admin recovery path.

### 5.1A §V21 L6 — per-device OTP contract (not yet running)

This is an additive V2.1 contract and does not replace the `AdminOtp` or
`OfflineUnlockCode` behavior above. Both new paths use a 32-byte raw
`device_otp_key` provisioned per PDA by the future `otp-provision` operation.

- **Device TOTP:** Build UTF-8 `SUPRA-PDA-OTP-V21-TOTP\\n<device_key>\\n<otp_key_version>\\n`, append `uint64_be(step)` where `step = floor(trusted_time_ms / 30000)`, then compute HMAC-SHA256. Apply RFC 4226 dynamic truncation, modulo 1,000,000 and zero-pad to six digits. Accept the ±2-step window only when the matched step is strictly greater than `last_step`.
- **Recovery 4-to-6:** When clock state is `CLOCK_UNTRUSTED`, use UTF-8 `SUPRA-PDA-OTP-V21-REC4\\n<device_key>\\n<serial>\\n<otp_key_version>\\n<challenge_4_digits>` as the HMAC-SHA256 message. Apply RFC 4226 dynamic truncation, modulo 1,000,000 and zero-pad to six digits. The preimage does not contain `loan_session_id` or `loan_rev`.
- PDA binds the four-digit challenge to its local session; it retains the challenge when reopening the same session and clears it on session change. A challenge cannot be reused within one `otp_key_version`. Three failures trigger a five-minute `elapsedRealtime` lock; reboot starts a fresh full five-minute lock.
- `otp-vectors.json` keeps the original `totp` and `offline_exit` arrays unchanged and adds `v21_device_totp`, `v21_recovery_4to6`, and `legacy_admin_recovery` arrays. Test vectors are not production keys.

### 5.2 Offline journal and access

`OfflineSessionJournal.java:67-139, 182-207, 297-349` migrates old pending
borrows into one strictly ordered `v2_journal`, binds state to the registry
identity, stores the per-device HMAC key in Android Keystore, and appends
BORROW/EXIT/HANDOVER entries with expected loan revisions. It blocks borrowing
while locked, in maintenance, conflicted, or awaiting sync. `V2Commands.flushJournal`
flushes the journal in order and treats the two 409 priority guards as retryable.

`ManagedAccess.java:11-43` requires default Home, no timed lock/gate,
no maintenance/reapproval lock, and either Device Owner policy or a connected
GuardService. Approved packages are certificate-bound; a local toggle never
bypasses enrolled policy.

### 5.3 Windows Hello and UI

`manager/src/hello.rs:7-24` uses `UserConsentVerifier::CheckAvailabilityAsync`
and `RequestVerificationAsync`, mapping Available/NotConfigured/Unsupported/
Error and Verified/Canceled/Failed. `gui.rs` invokes `unlock_with_fallback` on
a worker path and renders the actual egui desktop dashboard; remote APK UI is
explicitly disabled (`REMOTE_APK_UI_ENABLED=false`).

## 6. §V21 — compatibility lock (actual-compatible form)

1. Preserve the existing route family and old route aliases; never silently
   rename `timed-lock`, `sync`, `command-send`, `command-status`, or journal
   operations.
2. Preserve unknown JSON fields forward-safely and keep `notices` as an array
   where the existing device snapshot provides it.
3. Preserve `state_rev` and `loan_rev` separately. A stale conditional command
   must fail; it must never apply to a newer session.
4. Preserve `LOCK_DEVICE`/`SECURITY_LOCK`/`RECALL_LOAN` and internal
   `REASSIGN_REVOKE_LOCK`. Do not introduce `UNLOCK_DEVICE` as a backend command;
   unlock remains timed-lock zero.
5. Keep `INTACT`, `SCREEN_BROKEN`, `DAMAGED`, `AVAILABLE`, `PENDING_REPAIR`,
   and the existing display labels in the §REAL legacy wire. The additive §V21
   asset model below is implemented only by the separately authorized backend
   branch; it does not rename or reinterpret the legacy wire in place.
6. Keep `AdminOtp` and `OfflineUnlockCode` encodings byte-identical across Java
   and Rust. Never log secrets, plaintext OTPs, or device credentials.

## 6A. §V21 M2 — canonical asset projection (backend branch target)

This section is the additive target for `feat/v21-backend`; it is not a claim
that the §REAL service already implements these fields. Legacy tables and routes
remain available. Backfill is additive and must not drop or rename legacy data.

| Legacy `condition` | `exterior` |
|---|---|
| `SCREEN_BROKEN` | `SCREEN_BROKEN` |
| `INTACT`, `DAMAGED`, or `NULL` | `INTACT` |

| Legacy lifecycle marker (precedence order) | `asset_state` |
|---|---|
| `LENT_OUT` | `LENT_OUT` |
| `SENT_FOR_REPAIR` (when not `LENT_OUT`) | `SENT_FOR_REPAIR` |
| `DAMAGED` (when neither marker above applies) | `DAMAGED_AT_DC` |
| `INTACT`, `SCREEN_BROKEN`, or `NULL` (remaining rows) | `AVAILABLE` |

The two mappings are independent: for example, a legacy `SCREEN_BROKEN` row
that is `LENT_OUT` backfills as `exterior=SCREEN_BROKEN`,
`asset_state=LENT_OUT`. Apply lifecycle precedence in the listed order, so an
active loan/repair marker is never lost. Every backfilled row starts at
`asset_revision = 1`. Every subsequent canonical or legacy-route write
increments `asset_revision` by exactly one. `INTACT` and `SCREEN_BROKEN` legacy
condition writes must preserve `LENT_OUT` and `SENT_FOR_REPAIR`; legacy
`DAMAGED` changes only `AVAILABLE` to `DAMAGED_AT_DC` and revokes any active
loan session through the shared reducer.

## 7. Verified root-cause corrections L1/L4/L5/M5

| Finding | Source-grounded correction |
|---|---|
| L1 — stale/out-of-order recall | The real fence is `(expected_loan_session_id, expected_revision)` plus durable `pdam_command` idempotency and Java post-ACK re-read; there is no `last_processed_command_seq` field in the live relay. |
| L4 — offline ordering | `OfflineSessionJournal` unifies legacy pending borrows with `v2_journal` and assigns one increasing sequence; `ManagedRelay` drains BORROW before later EXIT/HANDOVER. |
| L5 — lock semantics | `SECURITY_LOCK` is unconditional and remains in `pdam_device_lock`; normal lock/recall are conditional. Unlock is `timed-lock(minutes=0)`, not a command result. |
| M5 — policy/condition | Live policy is certificate-aware `{package_name, cert_hash, allowed}` with `policy_rev`; protected-package deny is enforced by the launcher policy layer, while live backend condition state is the three-value condition plus audit/review fields. |

## 8. §V21 forward names and implementation boundary

The §V21 fields `asset_revision`, `device_policy_revision`, `package_deny`,
`kpi_v21`, `trusted_server_time` as a generic response block,
`execute_allowed`, `recall_state`, `ota_outdated`, `launcher_locked`, and
`OTP_PROVISION*` are not §REAL wire claims. They are explicit additive targets
for the separately approved `feat/v21-backend` implementation, including the
M2 mapping in §6A. Tests/fixtures describe that target wire and must not be read
as proof of deployed/runtime behavior.

## 9. Grounding index

| Fact | Source |
|---|---|
| Route family, tables, commands, sync and condition | `supra-inventory/service/src/pda-manager-relay.ts` lines 89–197, 1180–1718, 2244–2675 |
| Worker/Core dispatch and WebSocket routing | `supra-inventory/service/src/core.ts` lines 817–830, 2698–2701 |
| Java transport and lifecycle | `ManagedRelay.java` lines 14–179, 219–359; `V2Commands.java` lines 10–235 |
| Journal and offline sequencing | `OfflineSessionJournal.java` lines 61–207, 297–400 |
| Notices and access policy | `NoticeInbox.java` lines 10–87; `ManagedAccess.java` lines 8–44 |
| OTP algorithms | `AdminOtp.java` lines 18–139; `OfflineUnlockCode.java` lines 18–59 |
| Manager transport/OTP/Hello/contract | `manager/src/relay.rs` lines 136–446; `offline_otp.rs` lines 1–155; `hello.rs` lines 1–24; `v2_contract.rs` lines 1–396 |

This document is specification metadata only. It does not change runtime code,
provider resources, release channels, D172, or Stable.
