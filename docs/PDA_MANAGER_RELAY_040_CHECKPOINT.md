# PDA Manager 0.4.0 service candidate — 2026-12-12

Owner approved Launcher 0.4.0 ALL OPTIONAL and separate portable PDA Manager 1.0.0, with Inventory as temporary read-only employee source, service as relay and local EXE as long-term history authority. This is an additive source candidate for the existing official production Worker / InventoryCore, not a deployment. No new resources, Web UI, Agent195 release, existing business route, D172 data/code or historical Stable changes. D173-E541 release recovery remains separate.

Implemented: exact active employee lookup through existing users data; narrow authenticated Agent-management endpoints; per-device random credential digest (registry DeviceKey is not authentication); isolated current device/loan/app/policy tables; concurrent manager cursors and acknowledgement queue, per-employee limit, return pending until PDA confirmation, per-package/cert global or device policy revision, delta snapshots, bounded input. No production data used.

Pending: independent full Worker/D172 regression, service security review (enrollment/credential rotation/revocation, manager retirement, queue recovery), authenticated device provisioning, offline session conflict and replay reconciliation, local history bootstrap/backup, full EXE and APK transport wiring, production field verification. No production deploy or release. Do not merge while required gates are missing. The new endpoints accept Agent-channel authenticated administrative users only; existing Web user management and Android sessions are unchanged.

## 21:51 continuation — rebase onto current Inventory main
Main advanced 52 commits, including E542 official Agent Lite technical receipt. Previous relay 7a3b95df76b136ac0e959d4fdfb73e749a6cf67f passed dedicated CI 48984267792, but global CI 23 PASS / 14 FAIL / 29 SKIPPED. Preserve that evidence; do not change E542, D172, Stable or main accepted authority. Merge the current main ed4233d24f37021034b2c64ade46974b64f3ebe8 into the relay candidate with only its additive route and isolated tables, update baseline isolation review to the exact current main, and fail the dedicated CI on newly unclassified historical failures. Reserve queue capacity for a return on admission of every loan; unchanged policy is a no-op. New exact CI pending. No provider deployment or release authorization receipt.

## 2026-12-13 — Owner production direction and source repair

- Owner 2026-12-13 authorizes production release of PDA Manager Relay only, subject to exact protected CI/release and verified production; no Stable, D172, Gateway, Firebase Rules, WMS or new provider resources.
- Verified PR1020 exact f16069a0 / main ed4233d2, 24 PASS 13 FAIL 29 SKIPPED; scoped CI 49017486661; D172 49017487226, E123 49017487345, Authority 49017486873, State 49017486800 PASS. All 13 failed job logs read; E086/E109 BUSINESS_OR_D172_DRIFT, E127 EXTRA_SOURCE_PATHS, E175 OUT_OF_SCOPE, E541 PR/branch. Eight historical failures remain visible; exact baseline comparison in scoped CI.
- New source repairs: bounded non-blocking temporary history with explicit cursor gap, independent policy sent/received/applied revisions, active account check and malformed login JSON rejection. Tests added/updated for new Owner contract; new exact CI required, not yet verified.
- Last verified historic Worker deploy run 48983156759, source ed0eed478fe78aa8ded49280abd2efcacd3a8d6c, health PASS in its log. Direct current health unavailable in execution environment; current production source and required branch checks unverified. Dedicated release gate, full regression, client receipt wiring and authenticated production checks still required. Do not merge/deploy on this checkpoint alone.

Device sync may send `received_policy_rev` and `applied_policy_rev` only after receipt and successful local application respectively. Manager device rows expose `policy_sent_rev`, `policy_received_rev`, `policy_applied_rev` (-1 means not reported); Manager must display them separately. History retention is at most 10,000 events; `history_floor` / `history_gap` expose unavailable prior history; current device state is authoritative. New Manager may register without old history. Historical loan route names remain for client compatibility; EXE need not operate lending/return. No production receipt or Owner PASS.

## Dedicated production gate candidate

- Owner 2026-12-13 approves exact PR1020 production Relay only; no new infrastructure, no D172/Stable/Gateway/Firebase Rules/WMS changes. Separate release grant, protected exact main merge and verified CI required.
- Source repair 3f3a43ef8521bb2ccbe63898ae3c134eb5e00d0c: Relay CI 49051690546, D172 49051690351, E123 49051690563, Authority 49051690823, Project State 49051690585 PASS. Global historical failures remain visible; no global PASS.
- Last deployed verified Worker ed0eed478fe78aa8ded49280abd2efcacd3a8d6c run 48983156759; GitHub compare ed0eed...ed4233d2 shows only ops/authority-manifest.json, ops/change-continuity/D173.json, ops/current-context.json, ops/project-state.json. Current live source must pass same exact pre-deploy fence.
- New independent production gate and scoped E097/E127/E175/E541 preflight routing preserve old denial plus all existing runtime, security, D172 and source checks. No historical permission reused. Actual protected merge only after latest exact CI; no deployment from PR.
- Existing deploy-beta path uses Relay-specific exact grant, live base fence, no Gateway/hostname/secret mutation, post-deploy public authentication-boundary probes. Authenticated production acceptance and client ACK wiring remain unverified.

Release marker `D173_PDA_MANAGER_RELAY_PRODUCTION_RELEASE:`; the gate binds to exact protected PR1020 merge parents, equal source tree, current base and complete exact CI. Historical grants must still deny; the actual runtime tests are unchanged. No required check may be waived. New exact CI pending.

## CI follow-up — b693c4aa

- E127 49052104278 and E541 49052104289 PASS; E109 code-only and E175 source/D172 jobs PASS, native jobs pending at inspection. Relay 49052104239, E123 49052104109, Authority 49052104032, State 49052104197 and D172 49052104292 PASS.
- E086 49052104039 passes legacy frame/startup/runtime/old E097 denial, then exposes obsolete E055 unconditional no-count assertion. Existing main operational-v2-core.ts unchanged; E209 source/test expressly require conditional filtered count for suffix or expanded picker rows. Update precise static invariant only; preserve all original SQLite parity fixtures and runtime source. No business source change.
- Deploy-beta edit triggered E126 49052104033; historical vc125 grant denies OUT_OF_SCOPE. Exact Relay preflight and explicit old denial; retain badge and D172 tests, require E126 release CI. No Android release authorization. New CI required; no deployment.

## Direct E055 workflow follow-up — 9f985642

- 9f985642 exact Relay 49052446853, E086 49052446885, E126 49052447038, E127 49052447134, E541 49052447066, Authority 49052447173 and State 49052447141 PASS.
- E055 direct workflow 49052447273 newly triggered by successor assertion repair, fails solely at historic E055 protected source pin preflight. Require explicit historic denial and independent Relay preflight; retain all E055 SQLite, E049, E169, D172, TypeScript checks; make direct workflow mandatory. Require every E109 and E175 native/emulator job to succeed.
- No source business changes, new exact CI pending; no production deployment.

## Production readback incident — 2026-12-13

- PR1020 protected merge b5678e66065f07bbd00c2446f3f0843cfc1bfacb, tested head 9592ca59b7e80272a399cef84961ec71e9c93f00: 31 PASS / 8 exact baseline FAIL / 32 SKIPPED; all 13 Relay-required workflows PASS. Main ruleset requires authority and continuity, no bypass.
- Worker deployment 49053004612: exact source gate, prior live base fence, wrangler deploy version 1af23cc8-8d80-4cbb-81c3-5a999cde3d0a, official and legacy health, storage/schema and existing auth/business/registry/Web checks PASS. Post-deploy PDA Manager negative route check FAIL; no individual status diagnostic. Production updated but Relay release not PASS.
- Firestore 49053004697 and D172 signed APK 49053004708 explicitly denied before provider mutation. No Gateway or secret mutation. Direct execution DNS unavailable. Add read-only synthetic HTTPS verification workflow without provider credentials or data changes to isolate actual status/error. No release rights or Owner PASS.

## Independent production readback — 08:51 ICT

- Independent live readback run 49053255011 job 150887044292 on diagnostic PR1023 head 236e3acaf1c7feda8721870b1e59b77f58fce54c, 2026-12-13 08:51 ICT: exact production source b5678e66065f07bbd00c2446f3f0843cfc1bfacb, health/storage/bindings PASS; four synthetic unauthenticated routes exact expected HTTP/error: login 401 INVALID_CREDENTIALS; Manager sync 401 PDA_MANAGER_AUTH_REQUIRED; device sync 401 DEVICE_CREDENTIAL_REQUIRED; setup redeem 400 INVALID_SETUP_TICKET.
- Original deployment run 49053004612 remains FAIL at initial immediate Relay route probe; failure did not reproduce, original cause unknown because per-route status not logged. Do not reclassify original run as PASS. Existing Worker deployment/version and independent live API boundary verified; no re-deploy needed on this evidence alone.
- Authenticated real Manager login, device enrollment and actual employee/session/app-policy application/OTP offline/clock recovery, plus Launcher PR41 client transport and trusted app-to-app provenance remain unverified. No real secret or personal data logged. Full RELAY PRODUCTION DONE, FIELD PASS and OWNER PASS withheld.

### Launcher/Manager handoff (source contract, not authenticated field evidence)

Host `https://inventory.supra.cc.cd`. POST JSON. Manager login `/api/pda-manager/auth/login` returns dedicated token; `code` and `logout` belong to Manager auth only. Manager operations under `/api/agent/pda-manager/v1/` use `Authorization: Bearer <dedicated token>`; register UUID `client_id`, sync with `state_cursor` and `policy_rev`, ack event `seq` only after local durable storage, handle `history_gap` and `history_floor`. Employee lookup `employee`, enroll/provision `setup-ticket` + `/api/pda-manager/setup/redeem`, device endpoints under `/api/pda/manager/v1/` use `x-pda-device-key` and `x-pda-device-token`. Device sync opt-in `employee_directory`, `fleet_version` and `policy_rev`, report `received_policy_rev`/`applied_policy_rev` only after actual local milestones; Manager renders the three revision states separately. App snapshot `apps` includes `app_hash`, `apps` entries label/package_name/version_code/cert_hash; admin `policy` uses `expected_revision`, empty device_key means global; CAS conflict must refresh, never silently overwrite. Fleet key version/time from authenticated responses, local TOTP; never log keys or tokens. Legacy borrow/return route names support session lifecycle; Manager UI not required to operate loans/returns. Actual clients must verify policy precedence and receipt, enrollment, offline conflict and local OTP on real devices before field acceptance.

## 0.4.2 simple discovery — PR1024 / Launcher PR42

Owner requests simplified deployment without CMD. PDA posts `/api/pda-manager/setup/request` with registry device key and device-local secret over TLS. Pending is not authorization. Manager reads `pending-devices` and confirms the exact screen fingerprint using `approve-device`. No fleet key or employee directory before approval. New PR scope only; old PR1020 release grant must deny. No new provider resources. New protected production authorization and CI required before rollout. Existing production remains b5678e66.

042 release continuation: independent grant `ops/pda-manager-042-release-authorization.json`, exact protected main merge only, old PR1020 release grant remains unchanged. Existing E097/E127/E175/E541/E126/E055 historical grants must deny; all runtime and isolation tests remain mandatory. No FIELD PASS until authenticated real PDA testing.

### 0.4.2 production receipt — 13/12/2026 11:25 ICT

PR1024 merged `790c67bab685d3a408ff11710449a212f91f55f3`. Deploy run 49065554151: exact source authorization and prior Worker fence PASS, Worker version `47e56955-e898-479e-b19d-c00f2c602341`, existing health/storage/source/business checks PASS; final synthetic route check FAIL, original cause unknown (no per-route output). Preserve failure. Independent no-deploy readback PR1025 run 49066473933 job 150929873097 PASS: exact live source/health and 7/7 unauthenticated boundary responses (login 401 INVALID_CREDENTIALS, manager sync 401 PDA_MANAGER_AUTH_REQUIRED, device sync 401 DEVICE_CREDENTIAL_REQUIRED, redeem 400 INVALID_SETUP_TICKET, discovery request 400 INVALID_ENROLLMENT, pending-devices and approve-device 401 PDA_MANAGER_AUTH_REQUIRED). No new infrastructure, no authenticated FIELD PASS. Launcher PR42 main CI 49064383980 4/4 PASS; signed manual-test APK 0.4.2 / EXE 1.0.2 still require Owner workflow dispatch.
