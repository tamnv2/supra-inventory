# D172-E065 — Ghi nhận hàng rớt OB × PP1291 release receipt (2026-12-28)

## Owner authority

Owner approved the complete isolated D172 scope on 2026-12-28 and directed: “Tiến hành xử lí riêng nhánh phục vụ app bắn rớt để không ảnh hưởng tới code các nghiệp vụ nhánh khác. Sau khi done pass code thì push và public phát hành !”

This receipt authorizes only the existing registered Worker additive OBPP API/Sheet sync and the signed standalone `cd.cc.supra.obpp1291` APK for D172. It does not authorize D173, Inventory/PDA Manager, Web, Agent, Stable, Firestore Rules, or any new provider resource/secret. D172 remains PENDING/HOLD and FIELD/OWNER PASS remain false.

## Source pin

- Branch: `feat/d172-e065-delete-sync-location-20261228`
- PR: #1073 (merged to main as `bdeb297a6b9aa5f46450df0a21f8724da5d4042d`)
- Base main: `7af6eac3072d1ff3870b75ca466e74e4884d3cf1`
- Reviewed source: `dba850e473176fe4466f61a7efdd5474a5bd6a4e` (B3 workflow-only follow-up to code source `dcbc9323d24e4183a2310460062de112b97561f3`).
- Release receipt commit: a release-metadata-only descendant of the reviewed source. `tools/d172_release_gate.py` rejects any post-source change outside the declared release-metadata paths; runtime, tests, tools, and workflows are frozen after the reviewed source.

## Implemented scope

- Clear-all: two-step app confirmation; one Core transaction with active count, one `DELETE_ALL` audit, per-record DELETE deltas, one `RECORD_CLEAR` outbox event; Google one `deleteRange` over business A2:K of `Ghi nhận Rớt`, preserving header, auxiliary L:N and other tabs, with fresh verify-empty before ACK; platform SQLite is cleared only after Core ACK.
- Deletion progress/fence: persisted `obpp_delete_ops` (ALL/SELECTED, total/done/status/retry_at); Core-only `/api/obpp1291/deletions/status` and `/api/obpp1291/deletions/active`; HTTP409 `SHEET_CLEAR_PENDING` while a global clear is pending/syncing/error; non-cancellable clear dialog, exact progress/error/retry Vietnamese strings, restart/login persistence; selected/single delete progress and disabled delete button without locking scan.
- Faster sync: one outbox claim of at most 100 events per Sheets invocation; up to 100 contiguous same-kind rows per `batchUpdate`; durable remainder left in outbox and retried by 5-minute cron; `RECORD_CLEAR` priority.
- Location rename: usage/revision discovery; two sequential old→new + affected-count warnings before PATCH; expected-revision/new-code/duplicate validation; stable `sheet_key`; cascade of active records with revisions, updated_at, actor, sync PENDING, RECORD events and change journal entries; `updated_record_count` response and `LOCATION_RENAME` audit; old APK non-empty rename returns HTTP409 `LOCATION_RENAME_REQUIRES_APP_UPDATE`, while empty rename remains allowed.
- Duplicate DO: HTTP409 `DUPLICATE_RECORD` adds `do_code` and historical `duplicate_count` (CREATE/CREATE_DUPLICATE_CONFIRMED audit count, at least active count); exact app dialog for create/edit; positive resends with the same `operation_id` and `allow_duplicate_do`, negative closes without recording.

## Source verification

- Reviewed source B3 exact-head GitHub Actions runs: D172 Backend isolated CI 52319137512 PASS; D172 Android code-only 52319137150 PASS; Repo Authority Guard 52319137228 PASS; Project State Guard 52319137413 PASS; shared D173-E123 Ownership/D172-safety 52319136884 PASS; PDA Manager Relay CI 52319137558 PASS.
- B3 differs from code source B2 only in `.github/workflows/d172-obpp1291-backend.yml`: PR CI checks out the exact PR head instead of GitHub's synthetic merge ref, and the E065 gate-preflight step runs only on commits whose subject starts `D172-E065_RELEASE:`. This was required because an earlier release-metadata commit failed preflight when PR checkout selected the merge ref whose subject lacked the release marker. Runtime, tests, tools and Android source were unchanged.
- Earlier reviewed source B2 passed GitHub runs 52317291315 (backend), 52317291446 (Android), 52317291483 (authority), 52317291533 (project-state), 52317291348 (shared E123), 52317291914 (relay). Public repository secret heuristic required replacing an inline test fixture expression; authority guard then passed.
- Local D172 isolated suite: 93/93 PASS, including `tests/d172-e065-delete-sync-location.test.mjs` and updated E014/E043/E053 contracts. Service TypeScript typecheck: PASS.

## Release gate and required sequence

1. This release-metadata-only receipt commit must pass exact PR-head backend CI including both E065 preflight components (worker and android), plus authority/state/shared D172-safety checks.
2. Protected merge to `main` with subject prefix `D172-E065_RELEASE:`. The merge must have reviewed source B3 as an ancestor and may contain only release-metadata changes after it; main must not contain unrelated post-base changes that would enter the release-gate diff.
3. Existing registered Worker deploys from the protected main merge through `deploy-beta.yml` gate `tools/d172_release_gate.py --component worker`; verify `/health` source_commit equals the protected merge SHA and `/api/obpp1291/status` is READY/SCOPED_CONNECTED before signing.
4. Dispatch `release-obpp1291.yml` on `main` with exact confirmation `DUYET D172 dba850e473176fe4466f61a7efdd5474a5bd6a4e`; the workflow requires the signed APK from the same protected main merge and publishes tag `obpp1291-v13` and channel `obpp1291-latest` with APK SHA256 verification.
5. Read back tag/channel/provenance. FIELD/Owner PASS remains separate and is not inferred from green CI or a technical release.

## Release execution evidence (2026-12-28)

- R2 receipt commit `c685535eae9180392b03b4e0cc58636cea45d7fb` passed both E065 preflights in D172 backend run `52319817367`; R2 Android `52319817288`, authority `52319817353`, project-state `52319818025`, shared E123 `52319817986` and relay `52319817423` also passed.
- PR #1073 merged to main as `bdeb297a6b9aa5f46450df0a21f8724da5d4042d` with subject starting `D172-E065_RELEASE:`. Reviewed source B3 is an ancestor; the post-source diff was limited to the E065 release-metadata paths. Main was unchanged from E065 base `7af6eac3072d1ff3870b75ca466e74e4884d3cf1` before merge.
- Existing Worker deploy run `52320441632` SUCCESS. Live readback: `/health` returned `source_commit` `bdeb297a6b9aa5f46450df0a21f8724da5d4042d` with empty `missing_bindings` and `storage.ok=true`; `/api/obpp1291/status` returned `READY` / `SCOPED_CONNECTED`.
- Signed release run `52320896726` SUCCESS on main `bdeb297a6b9aa5f46450df0a21f8724da5d4042d` with exact Owner confirmation `DUYET D172 dba850e473176fe4466f61a7efdd5474a5bd6a4e`. Tag `obpp1291-v13` targets `bdeb297a6b9aa5f46450df0a21f8724da5d4042d`; asset `obpp1291.apk` is 6194856 bytes with SHA256 `6242933c670c3d34183c56974aebde977b761fdba671d00c9aa6248d54f0c2ec`; channel `obpp1291-latest` manifest has `package_name=cd.cc.supra.obpp1291`, `version_code=13`, `version_name=1.0.13`, matching v13 APK URL and same SHA256.
- Unrelated pre-existing D173-E109/E175 PR workflow failures and the D167 Firestore Relay main guard failure were not part of E065 and were not modified.
- Technical release PASS is separate from FIELD/OWNER PASS. FIELD_PASS = false; OWNER_PASS = false; D172_HOLD = true.

## Current boundary

CODE / CI / TECHNICAL RELEASE: PASS for E065 at main `bdeb297a6b9aa5f46450df0a21f8724da5d4042d`; signed `obpp1291-v13` published and channel read back. FIELD_PASS = false; OWNER_PASS = false; D172_HOLD = true.
