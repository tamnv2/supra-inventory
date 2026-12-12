# D173-E541 Agent Lite — approved scope and release acceptance

Baseline: C# Agent v195 / Host14. Draft branch from d819cf329c9db8b3641f5ce4a8cce9681457ac11. No Rust reuse. This document is implementation scope, not a completed implementation or release.

## Approved product
- One WinForms window: online roster with existing columns/search/filter/refresh and role-scoped contact/kick/end actions; input or scanner Enter, concurrent independent request IDs, own daily results and actual processing Agent.
- C# Lite independent version 1.0.0, process, install/config/DPAPI data, startup and OTA. No browser, host/runtime distribution, SKU production or WMS execution; same existing Agent session and protected exit/logout behavior.
- Stable displays its own kind and Lite kind with build, not a new HA role. Keep the technical Stable channel gate unchanged.

## Authority and interoperability gates
- Current direct Firebase password login grants general ADMIN/PICKPACK_ADMIN rights. Existing rules permit only authenticated Picker to create ANDROID_CONFIRM_V1; existing operator role may ACK and write HA. Never let a user-selectable client mode, source string or build number establish a security boundary. Implement authenticated scoped Lite credentials/session authority and verify at server and rules; deny stale/replaced sessions, spoofed sender/source, unauthorized management, HA/guard/ACK/SKU mutation. Preserve normal existing admin and PDA rights.
- Use shared per-account Agent session document and current CAS semantics, not a second independent login claim. Require current session and immutable request identity at submit and ACK read. Preserve same-account replacement behavior; no Web/Android session change.
- Use the existing relay queue and approved resources. A distinct Lite source needs explicit validation in rules and both REST and gRPC ingress, existing recovery and audit/retention paths. The fields identifying sender and generation must be verified, not accepted from user input; do not impersonate Android Picker. A separate visible roster projection must not evict Stable candidates from bounded HA queries or be treated as PRIMARY-ready. Existing agent_sync/roster mechanisms should be reused when safe; no new provider resource.
- If no authoritative ready PRIMARY or source unavailable, disable new submit and show a reason. Distinguish server-accepted from confirmed, explicit failure from unknown. Persist pending identity and recover same request without a duplicate WMS mutation. No blind retry after uncertain click.
- Keep D172 isolated, old PDA/Stable compatible, no new resources, no technical Stable promotion. No unverified live WMS operations.

## Required acceptance
1. Real login/restore/protected exit/logout/kick; two Lite devices and mixed Stable/Lite with same account; different accounts on same PC; revoked session unable to submit/manage/read others.
2. Real roster lifecycle/filter/actions and server negative RBAC, including Lite unable to join HA or ACK; Stable PRIMARY/STANDBY and PDA unchanged.
3. Input/scan/Enter, multiple independent requests, terminal success/failure/already-confirmed/uncertain, same-request recovery, lost network/reconnect, exact sender isolation, concurrent PDA/Lite, failover and duplicate guards.
4. Native Windows x64 build with no WebView2/Host/WMS/HA/SKU runtime in Lite; independent signed/verified distribution and OTA. Exact-source mandatory CI/security/authority/continuity/D172 checks and protected release receipt.
5. Compare idle CPU/RAM/disk/network and Firebase/DO reads/writes under representative real roster and submit load. Do not infer savings from code structure. FIELD and Owner acceptance remain separate.
 
## Current working status
Stable roster label source change only, not built or published. No Lite application, token/relay implementation or passing tests yet. PR #1015 E540 is a separate pending receipt; reconcile the journal before promotion. No accepted baseline or runtime change.

### E541 continuation: security fence first
- Reserve signed `app_session_channel=AGENT_LITE` for the future scoped capability. Existing Firestore role grants and RTDB grants deny this channel, including a token accidentally carrying ADMIN/PICKPACK_ADMIN claims. This is a deny-only step, not authentication or Lite access implementation. No such token is minted by this patch; do not expose a broad legacy Firebase token to Lite. Existing unscoped legacy and AGENT/ANDROID roles remain on the prior paths.
- Existing Firestore emulator now checks denied queue reads/ACK, HA, guard, Agent session and roster access, and positive existing Agent read compatibility. New exact CI, RTDB runtime and D172 regression evidence pending. No new provider calls or resources.
- Derived context corrected to PR1016 following Authority failure at pre-change HEAD 2939f006. E175 source contract and E190 source regression remain failed; native Agent/Android on prior E175 HEAD passed only. Do not merge until all applicable guards pass and E540 receipt is reconciled.

### Worker session implementation
- Existing eligible Agent account and password/OTP proof; no new Firebase identity, password migration or privileged token exposed. Signed scope is AGENT_LITE with non-administrative Firebase role, independent signed operator role and server-generated instance. The Worker rechecks the existing user and exact shared session claim; legacy Agent endpoints continue to reject non-AGENT channels.
- Login uses existing per-account CAS schema. Conflicts return a 120-second Worker-only signed takeover grant tied to the previously observed instance. Issuance precedes conditional write; losing concurrent requests do not receive a token. Renew checks user status/role/password timestamp and current claim. Logout requires fresh proof and exact updateTime precondition.
- The separate seven-day sliding renewal grant uses the existing RSA signer with distinct audience and type, cannot be exchanged at Firebase, and is revoked by session replacement/logout. If offline beyond its lifetime, reauthentication is required. No Firebase refresh/custom token returned to Lite. No polling, new resources, live provider changes or direct business grants.
- Source candidate only; validate actual Firebase claims, session fencing, security negative paths, existing clients, UI/transport and release before deployment. Existing ba4dfdd emulator/authority/state/D172 results do not certify new source.

### First authentication CI repair
- Exact 3f3672f0 failed TypeScript at the two legacy Business/Read API identity returns. Deny Lite at those ingress helpers rather than widen types/permissions. Add signed password-change stamp to bearer validation (renewal was already bound); regression covers stale bearer after password change. CI 48787511838 and D172 48787511159 failed before auth runtime/regression execution; exact retest mandatory. No deployment.

### Auth repair evidence and Worker relay candidate
- Exact 122971da scoped auth CI 48787870688, D172 48787870852, Firestore emulator 48787871308, Authority 48787870928 and State 48787870909 PASS; scoped fixture tests do not establish actual Firebase or complete app PASS.
- Worker relay transaction requires current sender and PRIMARY claims, roles, same-generation fresh lease and an explicit current-heartbeat Lite capability marker. Existing queue only, server-authored source/identity, immutable time-bound request ID, no retry of uncertain write. Exact own-session result endpoint returns sanitized outcome, no direct Firebase read or write grant. Current v195 cannot admit Lite work until compatible source and release are ready. Stable integration, relay tests, roster, client and distribution still pending.

### Integrated relay source
- 935d3450 scoped auth CI and D172/Authority/State/Firestore emulator PASS; new relay tests not included in that run. Existing Stable lease advertises heartbeat-bound Lite protocol only when relay/WMS ready; no new heartbeat. REST/gRPC accept both explicit sources, Lite rate identity isolated, no synthetic PDA presence. Exact own-request get while current Lite claim; no list/write. Stable Lite ACK/recovery fence current PRIMARY/account session. Existing audit export covers both sources. Worker fixtures and emulator tests added; current CI/native integration pending. No deployment.

### Latest Owner decision — portable distribution
- Windows x64 standalone `SUPRA.Agent.Lite.1.0.0.exe`; no Setup, installation, or helper artifact. Reuse the existing v195 Costura embedding approach for managed and native dependencies. Independent DPAPI data remains under the existing Lite path. OTA replaces the running portable EXE at its actual path using a temporary copy of the same binary, with SHA-256, product/version checks, parent exit, atomic replacement, self-test and rollback. No new provider resource or signing authority. Installer tests are superseded by direct EXE and portable OTA tests; security/compatibility gates remain mandatory.

### Protected portable publication
- The existing released v195 does not advertise the required Lite capability; source candidate v196 retains Host14 and only E541 compatibility changes. It is not a published version or accepted-base promotion. Existing inventory-channel remains untouched until separately authorized and verified scoped compatibility rollout.
- The dedicated main-only official Lite publishing workflow uses the exact Windows PR artifact, exact CI and protected merge provenance, deployed Worker/Firestore/RTDB and compatible Agent receipts, authenticated mixed-fleet and workload evidence. The current canonical state deliberately has no `release_authorization` receipt because those prerequisites are incomplete. The publishing gate refuses missing, stale, skipped or mismatched evidence. No release dispatch or provider deployment is authorized by this source-only addition.
- Distribution uses the current controlled GitHub Release and SHA-256 convention; the official version is published only after draft asset readback, then the separate `agent-lite-channel` manifest is read back. Initial release refuses overwrite of any existing tag/channel. No Setup, no replacement of v195 or Host14, no new cloud resources. Authenticode is not claimed.

### Owner v196 compatibility rollout authorization (2026-12-12)
- Owner explicitly authorizes operational Agent196 and both releases subject to E541 gates. Existing production-serving Beta channel only; technical Stable unchanged. Preserve the immutable v195 tag and Host14. Rollout order: exact protected source/applicable CI, existing Firestore/RTDB Rules and Worker readback, then Agent196 distribution with native smoke/checksum and v195 rollback on failed channel switch. Lite official publishing still requires actual authenticated mixed-fleet/usage acceptance and deployment evidence.


### Exact-source readiness and release priority (2026-12-12)
- Exact `15cb528a` native/scoped/E175/authority/continuity/D172 and applicable component checks PASS. The historical evidence job matched 14/14 remaining failure signatures; these remain FAIL, not waived checks. See `ops/project-state.json#d173_agent_lite.runtime_failure_review` for actual run IDs and evidence. The metadata-only checkpoint preserves the verified source tree. Existing protected merge must still enforce all required checks.
- Owner prioritizes official distribution for direct testing; proceed with existing gated compatibility rollout first. No declaration of FIELD/OWNER PASS or waiver of authenticated mixed-fleet/usage acceptance. PDA/Web/Host14/D172 remain unchanged.


### Protected partial rollout and release-only recovery
Protected PR1016 merged 834a5328234369ea0d60e2e6735c0c4e07dc52a7 from exact 137649d0 final HEAD after 35 success/14 inherited failure/33 skipped, required checks PASS and 14/14 historical comparison. Main Worker deployment 48848737730 health + root secret + SQLite PASS; RTDB Rules 48848737313 exact gate, PUT and readback PASS; Authority 48848737319 and Continuity 48848737349 PASS. Firestore run 48848737470 failed before Rules mutation at default database/queue index verification (silent jq predicate; exact database exists; Admin API canonical index name parser corrected with fail-closed exact location, READY state, COLLECTION scope and ordered field checks, no index creation). Agent196 48848737385 failed before build/release on Windows cp1252 UnicodeDecodeError reading source; explicit UTF8 version and command decoding corrected. Recovery-only branch preserves entire product/runtime/rules tree from merged source; protected recovery gate checks exact PR/base/merge/source, applicable recovery CI and immutable original successful Worker/RTDB receipts. Firestore and Agent only rerun; official Lite gate preserves authenticated mixed-fleet/usage and candidate SHA, now supports exact staged runtime receipts across protected recovery. No new provider resources, release tag or OTA mutation from failed Agent job, no FIELD/OWNER PASS. Recovery test fixtures and exact CI pending.

### 2026-12-12 Owner field failure repair (PR1019)
Owner reports kick, automatic PDA roster, vertical alignment and overall business NOT PASS. Source candidate uses existing InventoryCore projection acknowledgement to emit data-free scoped WebSocket invalidation, authenticated Worker snapshots, no new Firebase grant or polling. Kick receipt distinguishes committed revocation and pending signal. Source only; exact native/CI, actual PDA logout, independent fleet/readiness and full mixed-fleet/usage acceptance pending. PR1017 Agent196 compatibility receipt preserved. No official Lite release.

Field repair candidate 34f21140 exact scoped 4/4 and native 2/2 PASS; global CI not all PASS. Follow-up candidate includes source-bound historical gate denial, roster epoch and generation fencing, input-triggered readiness and same-ID reconnect recovery. No new runtime authority or release until actual acceptance.

### Latest Owner priority — business acceptance first (2026-12-12)
2026-12-12 Owner explicitly directs skipping Usage testing in the current E541 repair round and prioritizing full business acceptance. Resource measurements are DEFERRED_BY_OWNER, not PASS. Prioritize actual Kick, automatic roster, call/chat/end, exact-ID concurrent Picklist results, account/session fencing, reconnection/failover, layout/history and portable lifecycle. Preserve security, mandatory CI/component/release guards, D172 isolation, existing resources and accepted base. Existing protected official release gate is not edited or bypassed; its remaining authenticated-usage receipt requirement is a separate release constraint, not a current development task. No inferred FIELD/OWNER PASS.
Contact lock UI now uses the same 60-second boundary as the existing Agent contact contract and refreshes locally at expiry. Exact native retest pending.
