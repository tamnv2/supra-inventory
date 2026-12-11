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
