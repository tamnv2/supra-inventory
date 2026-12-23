# V2.1 Contract — STEP 1A-FIX progress (REAL wire reconciliation)

## Step 2/6 — Backend implementation progress

- [x] M2 contract mapping and `asset_update` V2.1 request/response fixtures locked;
      schema fixture validation passes for all three `asset_update` fixtures.
- [x] M2 canonical asset persistence, migration, reducer, routes, and KPI.
- [x] L1/L4 command ACK/result, notice, and 0.4.13 compatibility.
- [x] L8 Picker revoke outbox and kill switch.
- [x] L6 per-device OTP provisioning.
- [ ] M5 two-phase batch policy and package deny.
- [ ] Unit/contract regression suite and full verification.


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
