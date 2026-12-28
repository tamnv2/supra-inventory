# D172-E065 — Ghi nhận hàng rớt OB × PP1291 release receipt (2026-12-28)

## Owner authority

Owner approved the complete isolated D172 scope on 2026-12-28 and directed: “Tiến hành xử lí riêng nhánh phục vụ app bắn rớt để không ảnh hưởng tới code các nghiệp vụ nhánh khác. Sau khi done pass code thì push và public phát hành !”

This receipt authorizes only the existing registered Worker additive OBPP API/Sheet sync and the signed standalone `cd.cc.supra.obpp1291` APK for D172. It does not authorize D173, Inventory/PDA Manager, Web, Agent, Stable, Firestore Rules, or any new provider resource/secret. D172 remains PENDING/HOLD and FIELD/OWNER PASS remain false.

## Source pin

- Branch: `feat/d172-e065-delete-sync-location-20261228`
- Draft PR: #1073
- Base main: `7af6eac3072d1ff3870b75ca466e74e4884d3cf1`
- Reviewed source (code + tests + docs + workflows + gate): `dcbc9323d24e4183a2310460062de112b97561f3`
- Receipt commit: a release-metadata-only descendant of the reviewed source. `tools/d172_release_gate.py` rejects any post-source change outside the declared release-metadata paths; runtime, tests, tools, and workflows are frozen after the reviewed source.

## Implemented scope

- Clear-all: two-step app confirmation; one Core transaction with active count, one `DELETE_ALL` audit, per-record DELETE deltas, one `RECORD_CLEAR` outbox event; Google one `deleteRange` over business A2:K of `Ghi nhận Rớt`, preserving header, auxiliary L:N and other tabs, with fresh verify-empty before ACK; platform SQLite is cleared only after Core ACK.
- Deletion progress/fence: persisted `obpp_delete_ops` (ALL/SELECTED, total/done/status/retry_at); Core-only `/api/obpp1291/deletions/status` and `/api/obpp1291/deletions/active`; HTTP409 `SHEET_CLEAR_PENDING` while a global clear is pending/syncing/error; non-cancellable clear dialog, exact progress/error/retry Vietnamese strings, restart/login persistence; selected/single delete progress and NS disabled delete button without locking scan.
- Faster sync: one outbox claim of at most 100 events per Sheets invocation; up to 100 contiguous same-kind rows per `batchUpdate`; durable remainder left in outbox and retried by 5-minute cron; `RECORD_CLEAR` priority.
- Location rename: usage/revision discovery; two sequential old→new + affected-count warnings before PATCH; expected-revision/new-code/duplicate validation; stable `sheet_key`; cascade of active records with revisions, updated_at, actor, sync PENDING, RECORD events and change journal entries; `updated_record_count` response and `LOCATION_RENAME` audit; old APK non-empty rename returns HTTP409 `LOCATION_RENAME_REQUIRES_APP_UPDATE`, while empty rename remains allowed.
- Duplicate DO: HTTP409 `DUPLICATE_RECORD` adds `do_code` and historical `duplicate_count` (CREATE/CREATE_DUPLICATE_CONFIRMED audit count, at least active count); exact app dialog for create/edit; positive resends with the same `operation_id` and `allow_duplicate_do`, negative closes without recording.

## Source verification (reviewed source `dcbc9323d24e4183a2310460062de112b97561f3`)

- Local D172 isolated suite: 93/93 PASS, including new `tests/d172-e065-delete-sync-location.test.mjs` and updated E014/E043/E053 contracts.
- Service TypeScript typecheck: PASS.
- GitHub Actions: D172 Backend isolated CI run 52317291315 PASS; D172 Android code-only run 52317291446 PASS (including Kotlin compile, debug/release assemble with disposable CI key, and isolated package check); Repo Authority Guard run 52317291483 PASS; Project State Guard run 52317291533 PASS; shared D173-E123 Ownership/D172-safety run 52317291348 PASS; PDA Manager Relay CI run 52317291914 PASS.
- Public repository secret heuristic initially rejected an inline test fixture expression; reviewed-source commit `dcbc9323d` replaced it with an environment-or-placeholder expression and the authority guard then passed.

## Release gate and required sequence

1. Push this release-metadata-only receipt commit; exact PR-head backend preflight (and the gate preflight in the D172 backend workflow) must pass on the release commit.
2. Protected merge to `main` with subject prefix `D172-E065_RELEASE:`. The merge must have the reviewed source as an ancestor and may contain only release-metadata changes after it.
3. Existing registered Worker deploys from the protected main merge through `deploy-beta.yml` gate `tools/d172_release_gate.py --component worker`; verify `/health` source_commit equals the protected merge SHA and `/api/obpp1291/status` is READY/SCOPED_CONNECTED before signing.
4. Dispatch `release-obpp1291.yml` on `main` with exact confirmation `DUYET D172 dcbc9323d24e4183a2310460062de112b97561f3`; the workflow requires the signed APK from the same protected main merge and publishes tag `obpp1291-v13` and channel `obpp1291-latest` with APK SHA256 verification.
5. Read back tag/channel/provenance. FIELD/Owner PASS remains separate and is not inferred from green CI or a technical release.

## Current boundary

CODE / CI: source verified. Release metadata preflight, protected merge, Worker deployment, signed v13 APK/channel: pending until the subsequent steps complete. FIELD_PASS = false; OWNER_PASS = false; D172_HOLD = true.
