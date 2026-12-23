# V2.1 Contract — STEP 1A-FIX progress (REAL wire reconciliation)

## Step 2/6 — Backend implementation progress

- [x] M2 contract mapping and `asset_update` V2.1 request/response fixtures locked;
      schema fixture validation passes for all three `asset_update` fixtures.
- [x] M2 canonical asset persistence, migration, reducer, routes, and KPI.
- [x] L1/L4 command ACK/result, notice, and 0.4.13 compatibility.
- [x] L8 Picker revoke outbox and kill switch.
- [x] L6 per-device OTP provisioning.
- [x] M5 two-phase batch policy and package deny.
- [x] Unit/contract regression suite and full verification.
## Step 2E/6 — Backend V2.1 patches from RCA 4E-2

Patched `service/src/pda-manager-relay.ts` only; tests extended in
`service/tests/pda-v21-backend.test.mjs`. No contract, launcher or Manager
behaviour was changed, and 0.4.13 Launcher / 1.0.16 Manager clients keep their
existing wire.

| # | Requirement | Change | Verification |
| --- | --- | --- | --- |
| 1 | Atomic `add-asset` for `asset_state`/`exterior` | `admin()` `add-asset` now accepts optional `asset_state` (`AVAILABLE`, `LENT_OUT`, `DAMAGED_AT_DC`, plus the `DAMAGED_SENT_REPAIR` alias for the `SENT_FOR_REPAIR` bucket) and `exterior`/`physical_exterior` (`INTACT`, `BROKEN_SCREEN`). Values are validated before any write and applied inside the same admin transaction, so a damaged unit is never created as `AVAILABLE`. Unknown or contradictory values return `400` with `INVALID_ASSET_STATE` / `INVALID_EXTERIOR`. `model: ""`/`null` stays optional and legacy callers are unchanged. | `2E add-asset stores asset_state/exterior atomically ...` |
| 2 | `model` backfill when `setup/redeem` merges a manual asset | `mergeManualAsset(serial, key, actor, model?)` records the setup/redeem `model` when the manual row has none, keeps the original `asset_id`, never creates a duplicate row, and keeps the more severe of the manual/device condition so a valid field state is not overwritten. All four call sites now pass the identity model. | `2E setup/redeem merge backfills ...` |
| 3 | Normalized `409` contract at `borrow` | Every rejection keeps the legacy `{error}` body and HTTP status, adds a distinct `error_code` (`PDA_ALREADY_BORROWED`, `LOAN_REVISION_CONFLICT`, `OFFLINE_CONFLICT_PENDING`, `PDA_DAMAGED`, `EMPLOYEE_LIMIT_REACHED`, `APK_REMOVE_IN_PROGRESS`, `MAINTENANCE_IN_PROGRESS`), and adds non-sensitive diagnostics: `current_loan_revision`/`expected_loan_revision` for revision conflicts, `active_device_count`/`multi_device_limit`/`condition_state`/`conflict_reason` elsewhere. Each rejected borrow writes one redacted `borrow-rejected` audit row with `device_key`, `error_code` and `loan_revision` only. | `2E borrow 409 exposes a distinct error_code ...` |

Regression evidence (local): `node --test service/tests/pda-manager-relay.test.mjs
service/tests/pda-v21-backend.test.mjs` -> 86 tests, 86 pass, 0 fail.

Still not claimed: no deployment, OTA, provider mutation or field/Owner PASS.


Scope: reconcile the locked PDA/Manager specification and contract tree against
source baseline `supra-inventory@f1c295562` and `supra-pda-launcher@2eaea94`.
Only `docs/PDA_SPEC_V21_LOCKED.md`, this progress file, and `contracts/pda-v21/`
are in scope. No runtime/business code was changed.

## Completed

- [x] Read the live Worker/DO relay, Worker/Core dispatch, Java launcher classes,
      and Rust Manager modules named by the task.
- [x] Replaced stale §REAL claims with the actual route family, auth/enrollment,
      `pdam_*` tables, state/loan revisions, sync/history/policy/notice/condition
      wire, WebSocket generations, journal ordering, access guard and Hello path.
- [x] Corrected command tokens: backend accepts `LOCK_DEVICE`, `SECURITY_LOCK`,
      `RECALL_LOAN`; internal reassign uses `REASSIGN_REVOKE_LOCK`; unlock is
      `timed-lock(minutes=0)`, not a backend `UNLOCK_DEVICE` command.
- [x] Corrected OTP claims: `AdminOtp` and Rust use 6-digit 30-second TOTP with
      HMAC-SHA1 derived authenticator plus legacy HMAC-SHA256, trusted elapsed-time
      anchor and replay fence; recovery is 6-digit HMAC-SHA256. `OfflineUnlockCode`
      is a separate 8-digit HMAC-SHA256 employee/session response over a 16-digit
      challenge. No RFC4226 REC4/REC6 or secret-provision response is claimed.
- [x] Recorded verified L1/L4/L5/M5 root causes from actual source lines.
- [x] Updated schemas/fixtures to actual wire names and types; retained only
      backwards-compatible fixture data where it is still valid.
- [x] Regenerated `contract-manifest.json` with baseline heads and SHA-256 table.
- [x] Mirrored the complete `contracts/pda-v21/` tree byte-identically to the
      launcher repository.

## Deliberate non-claims

- No production deployment, OTA, provider mutation, D172 change, Stable action,
  field test or Owner PASS is inferred from this documentation/contract update.
- Draft-only names (`asset_revision`, `device_policy_revision`, `package_deny`,
  `kpi_v21`, generic `trusted_server_time`, `OTP_PROVISION*`) are explicitly
  marked unimplemented rather than represented as live wire.

## Verification target

- Contract manifest baseline: `f1c295562` / `2eaea94`.
- SHA-256 comparison between both contract trees: 100% identical.
- Forbidden code zones touched: 0 files.
