# V2.1 Contract — STEP 1A progress (READ-ONLY CODE GROUNDING + LOCKED SPEC/CONTRACT)

Scope: lock the V2.1 PDA/Manager wire spec + JSON Schemas + OTP vectors + fixtures + manifest,
synced to `supra-pda-launcher`. **No business code mutation** (`service/src/`, `app/`,
`setup/`, `manager/`). **No `obpp1291/` touch.**

Working branch: `feat/v21-contract` in both repos.

## Checklist

- [x] 1 — Survey real wire & lock `docs/PDA_SPEC_V21_LOCKED.md` (live enums, protected
      packages, backward-compat rules, M2 mapping, kpi_v21 rights, L1/L7/L9/L10, L8, M1,
      M5, invariants + fixed UI strings) → `531065a3`+spec commit
- [x] 2 — Lock JSON Schemas under `contracts/pda-v21/schemas/` (Request & Response for every
      endpoint/device-op, with types, required/nullable, time units, HTTP + error codes)
      → 10 files: common + 9 endpoint schemas; all valid JSON.
- [x] 3 — Lock Offline OTP algorithm & emit `contracts/pda-v21/otp-vectors.json`
      (>=10 vectors: TOTP + 4-digit recovery + leading-zero padding)
      → 11 vectors (6 TOTP + 5 recovery), leading-zero edge cases included;
      algorithm locked in `otp-algorithm.md`; generator `gen-otp-vectors.js`.
- [x] 4 — Emit success & error fixtures under `contracts/pda-v21/fixtures/` +
      `contract-manifest.json` (contract_version, baseline commit SHAs,
      per-file SHA-256 table) → 25 fixtures (all schema-validated), device-keys,
      manifest with 41-file SHA-256 table + both-repo baseline HEADs.
- [x] 5 — Sync `contracts/pda-v21/` to `supra-pda-launcher/contracts/pda-v21/`
      (SHA-256 match 100%) + short report (<30 lines)
      → 42-file tree mirrored byte-identical (`diff -rq` clean); manifest
      SHA table 41/41 matches on the launcher side; launcher commit `29ba772`.

## Real-code deviations surfaced during grounding (running wire vs. V2.1 spec)

- No Rust `manager/` exists anywhere in the workspace; the PDA relay/"Manager" side is C#
  (`supra-inventory/relay-agent/*.cs`). Task's `manager/{relay,offline_otp,hello,gui}.rs` is
  forward-looking only.
- Running PDA admin auth is a **daily 4-digit emailed password** (`service/src/launcher-password*.ts`)
  + client `TimeCodeVerifier` (HHmm containment) + privileged OTP — **not** RFC4226 TOTP.
- `service/src/pda-manager-relay.ts`, `ManagedRelay.java`, `V2Commands.java`,
  `OfflineSessionJournal.java`, `NoticeInbox.java`, `ManagedAccess.java`, `AdminOtp.java`,
  `OfflineUnlockCode.java` do **not exist** under those names.
- Domain terms `LOCK_DEVICE`, `RECALL_LOAN`, `kpi_v21`, `package_deny`, `device_policy_revision`,
  `offline_otp`, `loan_session_id`, `asset_revision`, `trusted_server_time`, `condition_matched`,
  `execute_allowed`, `recall_state`, `ota_outdated`, `launcher_locked`, `otp_provision(_ack)` have
  **0 hits** in running `service/src` — V2.1 is a new contract.
- Protected-package set is real and lives in
  `supra-pda-launcher/app/src/main/java/vn/supra/pdalauncher/GuardService.java`.

## Baseline commits (for `contract-manifest.json`)

- `supra-inventory` @ `feat/v21-contract` parent: `6936c6f8` (branch created from working HEAD)
- `supra-pda-launcher` @ `feat/v21-contract` parent: `c33a8262`
- See `contracts/pda-v21/contract-manifest.json` for the authoritative recorded SHAs.
