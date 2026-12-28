# D172-E066 — OBPP v13 HTTP 500 schema self-heal Worker-only release receipt (2026-12-29)

## Owner authority

Owner reported field error `Service lỗi HTTP 500 [OBPP_REQUEST_FAILED]` after updating Android OBPP to signed `obpp1291-v13` (`1.0.13`) and explicitly approved code and Worker-only deployment: “Ok chốt chạy code và triển khai”.

This receipt authorizes **only** deploying the existing registered Worker (`supra-inventory-beta` on `inventory.supra.cc.cd`) from the exact reviewed source plus release-metadata-only commits. Signed Android APK `obpp1291-v13` (`version_code=13`) and channel `obpp1291-latest` remain unchanged; `tools/d172_release_gate.py --component android` explicitly denies Android publication. No D173, Inventory/PDA Manager, Web, Agent, Firebase Rules, Stable, or new provider resource/secret changes are authorized. D172 remains `PENDING/HOLD` and `FIELD_PASS = false`, `OWNER_PASS = false`.

## Root cause and isolated fix

- **Root cause:** D172-E065 added table `obpp_delete_ops`, column `obpp_outbox.op_id`, and three indexes inside `service/src/obpp1291-core.ts::initializeObppSchema()`. Production `InventoryCore` SQLite already satisfied `service/src/core.ts::isExistingSchemaReady()` (E097 warm-boot fast-path) and returned early without invoking `initializeObppSchema()`, leaving `obpp_delete_ops` and `obpp_outbox.op_id` absent on live Production.
- **Fix:** Added read-only `isObppSchemaReady(state)` and RAM-cached `WeakSet<DurableObjectState>` `ensureObppSchema(state)` directly inside `service/src/obpp1291-core.ts` before authenticated business/sync routes in `handleObppCoreRequest()`. Zero edits to shared `service/src/core.ts` (avoiding D173 legacy full-table migration scans and `SQLITE_NOMEM` risk), additive/idempotent single-pass self-heal preserving all existing Production data and outbox rows, fail-closed on fatal SQLite storage errors.

## Source pin and CI evidence

- Branch: `fix/d172-e066-obpp-schema-selfheal-20261229`
- PR: #1075
- Base main: `e121893e1717e88a15e26335cc351c29062d5150`
- Reviewed source SHA: `fdeb0f4472c92fbbb0adae4b510c628434711408`
- Exact-head GitHub Actions runs on reviewed source:
  - D172 OBPP1291 Backend isolated CI: `52400014833` PASS (includes `tests/d172-e066-obpp-schema-selfheal.test.mjs`)
  - Repo Authority Guard: `52400014729` PASS
  - Project State Guard: `52400015623` PASS
  - D173 E123 Owner Scope CI and D172 Safety: `52400015831` PASS
  - PDA Manager Relay CI: `52400014955` PASS
  - D167 predeploy product verify: `52400014865` PASS; D170 host compat: `52400015237` PASS; D166 log/usage: `52400014864` / `52400015583` PASS
- Local verification: `service` TypeScript typecheck PASS; D172 isolated suite `87/87` PASS; shared D173-E123/E108/E109 regressions PASS; Python authority/state/continuity/secret guards PASS.

## Release gate and sequence

1. This release-metadata-only commit with subject prefix `D172-E066_WORKER_ONLY:` must pass exact PR-head D172 backend CI (including `--component worker --preflight` PASS and `--component android --preflight` DENIED), authority, project-state, and shared D173-E123 checks.
2. Protected merge to `main` with subject prefix `D172-E066_WORKER_ONLY:`.
3. `deploy-beta.yml` validates `tools/d172_release_gate.py --component worker`, deploys existing `supra-inventory-beta` Worker, and verifies `/health` exact `source_commit`, `storage.ok = true`, `missing_bindings = []`, and `/api/obpp1291/status` (`READY` / `SCOPED_CONNECTED`).
4. Signed APK `obpp1291-v13` remains unchanged; Owner verifies on physical Android PDA to establish FIELD/OWNER acceptance.

## Release execution evidence (2026-12-29)

- Receipt commit `c9291b8fc13c1ea607ce5f8ce29435cc9484c2f1` passed Worker-only preflight (and denied Android publication) in D172 backend run `52400411303`; authority `52400411266`, project-state `52400411281`, shared E123 `52400411544`, relay `52400411074`, D167 `52400411607`, D170 `52400411292`, D166 `52400411573`/`52400411120` all PASS.
- PR #1075 merged to `main` at `02c55a88c11a670eebecef2261acaeb140fe6dad` with subject `D172-E066_WORKER_ONLY: merge E066 reviewed source fdeb0f447 and receipt c9291b8fc`.
- Existing Beta Worker deploy run `52400669189` completed `SUCCESS` on `02c55a88c11a670eebecef2261acaeb140fe6dad`.
- Live Production readback on `https://inventory.supra.cc.cd`:
  - `/health`: `status = "ok"`, `environment = "beta"`, `source_commit = "02c55a88c11a670eebecef2261acaeb140fe6dad"`, `missing_bindings = []`, `storage.ok = true` (`schema_version = 17/17`, `operational_v2.ready = true`).
  - `/api/obpp1291/status`: `status = "READY"`, `service = "OBPP1291"`, `sheet = "SCOPED_CONNECTED"`.
  - Unauthenticated `/api/obpp1291/deletions/active`: HTTP `401` (fail-closed).
- Signed Android APK `obpp1291-v13` (`version_code=13`, `1.0.13`, SHA256 `6242933c670c3d34183c56974aebde977b761fdba671d00c9aa6248d54f0c2ec`) and channel `obpp1291-latest` were not republished or mutated.
- Technical release PASS is separate from FIELD/OWNER PASS: `FIELD_PASS = false`, `OWNER_PASS = false`, `D172_HOLD = true`.

