## D173-E123 — Picker logout + Agent roster (Owner 03/11/2026)

Picker Android displays nonblocking corner warning from T-15 minutes; automatically logs out at 14:00/22:00 according to its server-authenticated login classification, no approval dialog. Re-login for overtime remains possible as a new session when business window is authorized. Agent session roster filters distinguish PDA Picker (existing RBAC controls) and PDA Reporter (read-only), without separate APK or new provider reads. This explicitly replaces the earlier E120 two-APK interpretation. Existing Agent CAS schedule/VPS decisions must converge across connected Agents, with stale prompts dismissed. See D173 E123 scope.

## D173-E093 — PickList confirm uncertain: đọc WMS lại, không bấm confirm hai lần

- Tuổi yêu cầu và mutation fence dựa trên Firestore created_at do máy chủ tạo; client_sent_at_ms của PDA chỉ phục vụ chẩn đoán, APK không thay đổi.
- Sau khi xác nhận WMS cuối cùng mà không chứng minh được kết quả, đối với duy nhất một PickList có thể nạp lại WMS có giới hạn và dò read-only đúng mã, duy nhất dòng, checkbox không sẵn sàng cùng nhãn "Xác nhận lấy lại hàng" trong cùng dòng. Chỉ positive proof này mới trả ALREADY_CONFIRMED và đánh dấu guard đã confirmed.
- Thất bại hoặc dữ liệu WMS mơ hồ phải giữ UNCERTAIN, khóa chống trùng; không tự retry click business, không tự bỏ guard hoặc ACK thành công giả. Multi-target partial success không tự quy kết.
- Triển khai chỉ Agent156 và Worker Usage hiện hữu, không thay đổi Android/APK, Firestore carrier, WMS business mutation, D172 hay Stable. Thẩm quyền: docs/D173_E093_AGENT156_P1_CONFIRM_USAGE_CYCLE_2026-10-28.md.

## D173-E079 — WMS same-row already-confirmed proof (Agent152)

For an exact unique PickList match in the SFT/SFT 3 Web Confirm table, if there is exactly one visible but disabled/not-ready checkbox AND a visible action labeled exactly `Xác nhận lấy lại hàng` on the **same row**, treat the PL as previously confirmed. Return existing `ALREADY_CONFIRMED` through the existing Firestore result ACK; do not click `Xác nhận lấy lại hàng`, create a new WMS transaction, or retry a confirmation. Android PickerController already presents ALREADY_CONFIRMED and SFT/SFT 3 return guidance; leave the APK and existing transmission schema unchanged. Missing/ambiguous PL or action proof follows prior safe retry/conflict logic and must never claim confirmed. Preserve exact code, session, 12s mutation guard, rate/HA and no extra quota reads. FIELD/Owner PASS still separate.

## D173-E022 — Reporter online trong Agent chỉ đọc (25/10/2026)

Danh sách Reporter kết nối qua WebSocket xác thực hợp lệ hiển thị cùng bảng người online nhưng khác vai trò; chỉ tên/mã/channel và không tác động Picker count, không hỗ trợ Kích, Liên hệ, Gọi về, hàng loạt hay wake WMS. Office mất kết nối Worker thì không tự suy diễn trạng thái online. Nhịp reconcile 5 phút PRIMARY / 10 phút standby là cơ chế phục hồi hiện tại, không xem là đảm bảo cập nhật tức thì. Code candidate PR729; chưa phát hành.

# ROLE_WORKFLOWS — Owner-approved business scenarios

Status: **CANONICAL PRODUCT SPEC**. Derived only from active Owner decisions; open items are explicitly marked.

## Global online-only rule

All business operations require online access to the authoritative Worker + InventoryCore service. There is **no offline business mode**.

- Do not create reports offline.
- Do not queue business mutations for later offline replay.
- Do not show fake `đã gửi`/success while disconnected.
- Do not write directly to Google Sheet as a fallback transaction path.
- Reporter/Admin/Root mutations are also online-only.
- Local SKU cache exists only to make online operational search fast; it is not offline transaction authority.

## Picker workflow

1. Authenticate with provisioned username/Mã nhân viên + password while the latest-version gate permits login.
2. Search the locally cached, server-synchronized SKU catalog; catalog authority remains the server.
3. Select a valid SKU. The UI prominently shows SKU + product name before submission.
4. Submit through the full-width `BÁO HẾT HÀNG` action while online.
5. Server enforces unresolved dedupe by `Picker + SKU` and idempotent request semantics.
6. If other Pickers already reported the same SKU, each Picker keeps a separate ticket while unresolved work is grouped into one processing batch.
7. Every authoritative batch mutation increments its batch version. A new report attached to an existing pending batch changes the affected set/version.
8. Picker sees own report state through authoritative API plus event-sequence WebSocket updates/delta recovery.
9. An unresolved mistaken report may be withdrawn within **60 seconds server time**. The affected batch/version changes accordingly; a batch becomes `CLOSED` when its final open ticket is withdrawn.
10. When Reporter resolves a batch, or D070 service timeout grants `SKIP_ALLOWED`, each exact affected Picker receives a critical result. In `PER_PICKER`, only the timed-out Picker is targeted until other Pickers receive their own result/final batch result. The app presents the result clearly and requires explicit acknowledgement tied to target user + notification event + batch/version.
11. Result delivery/ACK telemetry does not redefine business resolution: the batch remains resolved even if FCM or a device receipt fails.
12. Today history remains visible immediately under the report form with clear business status and ACK state where relevant.

## Shortage recurrence / episodes

- A finalized shortage episode is immutable.
- If the same SKU is reported later after a prior `HAS_STOCK`/`SKIP_ALLOWED` episode, create a **new processing batch**.
- The new batch may carry `previous_batch_id` referencing the most recent resolved episode for that SKU.
- UI/reporting may show recurrence context such as previous resolution time and elapsed time.
- Never reopen the old finalized batch as the new shortage episode.
- A `CLOSED` batch caused only by all Picker withdrawals is not treated as a confirmed resolved shortage episode for recurrence linkage.

## Reporter workflow

1. Open/focus the operational queue, ordered by the canonical deterministic rule:
   - higher currently affected Picker count first;
   - tie → earlier `first_report_at` first.
2. Each pending item shows SKU, product name, affected Picker count, first report time, waiting duration and server-derived SLA state.
3. SLA is warning/escalation only. It does not auto-Skip, auto-resolve or silently change the canonical queue ordering without another explicit Owner decision.
4. Expand batch detail to see affected Picker tickets without shrinking/displacing the two primary actions.
5. Resolve as `HAS_STOCK` (`CÓ HÀNG`) or `SKIP_ALLOWED` (`CHO SKIP HÀNG`).
6. Both resolution actions require a deliberate UI confirmation naming SKU/product and affected Picker count before the mutation is sent.
7. `CHO SKIP HÀNG` keeps the explicit impact confirmation and, by default, holds the final confirm action disabled for 5 seconds. Each signed-in user may disable/re-enable this client-side delay from personal Account settings. The delay is an interaction guard only; it does not alter server authorization/state semantics. No password/OTP is required for the normal Reporter action.
8. `SKIP_ALLOWED` may be corrected to `HAS_STOCK` within **5 minutes server time**. Correction is a new immutable lifecycle event; the original Skip event remains auditable.
9. Resolution/correction creates event/version metadata used by realtime and critical Picker notification/ACK tracking.
10. Reporter can see result/ACK progress where operationally useful, e.g. acknowledged vs affected Picker count, without blocking the resolved state.
11. Web exposes the complete live pending queue through bounded pagination rather than silently truncating the queue at a fixed client limit; all/warning/overdue summary filters operate over that complete queue.

Web and Android both prioritize this queue. Android/PDA uses larger touch actions; Reporter Web uses a denser table/list appropriate for full-shift operation.

## Admin workflow

Admin inherits Reporter workflow and additionally:
- creates/manages Reporter accounts;
- configures flexible HR Sheet source including URL, exact tab, source column for Mã nhân viên and source column for Họ và tên;
- runs Preview → explicit Apply for Picker provisioning;
- manages Picker lifecycle independently from HR source membership: open, disable or delete one/many/all Picker accounts;
- manages Master SKU/import;
- uses Admin dashboard/reporting including SLA/recurrence operational views;
- configures approved SLA thresholds/settings;
- uses allowed system/status/diagnostics/account functions.

Admin does not manage ROOT and does not create ADMIN.

### Admin on PDA

Admin must not be rendered as only Reporter. After login it receives a concise operational launcher grouped into:
- **Vận hành** — queue/results and Reporter work;
- **Quản trị** — concise role-allowed entry points;
- **Hệ thống** — service/update/log/diagnostic entry points.

Deep HR, Master SKU and detailed reporting remain Web-first.

## Root workflow

ROOT inherits **all Admin + Reporter workflow capabilities** and additionally:
- creates/manages ADMIN;
- creates/manages REPORTER directly;
- manages Picker lifecycle with the same or higher authority than Admin;
- accesses Root-only operations;
- remains protected from normal subordinate account-management flows.

ROOT PDA uses the same launcher model with Root-allowed entries; deep management remains Web-first.


### Root permission-review workflow

For acceptance testing, the actual ROOT identity may temporarily select an effective role of ROOT, ADMIN, REPORTER or PICKER from the pinned Web header control.

1. Service verifies immutable `base_role=ROOT`.
2. Service stores the effective-role override and closes existing realtime sockets for that Root identity.
3. Web immediately clears role-scoped view state, reroutes to the selected role's normal landing surface and reconnects realtime.
4. All normal service authorization uses the selected effective role. Root-only/Admin-only operations are genuinely forbidden while the effective role is lower.
5. Android refreshes `/api/auth/me` on resume; if the effective role changed, it rerenders the corresponding Picker/Reporter/Admin/Root surface.
6. The role selector remains available to the base ROOT identity on Web even while effective permission is lower, allowing ROOT to return to ROOT.
7. No other role receives this selector or recovery route.


## D063 consolidated Admin/Root workspaces

- Left navigation has at most three child items per large business group. Related functions use internal tabs/sections instead of additional sidebar entries.
- `Vận hành báo hàng`: live pending queue + recent results.
- `Tổng quan & báo cáo`: operational overview + detailed report.
- `Trạng thái hệ thống`: network/service/realtime/version/diagnostic state.
- `Nhật ký`: Admin/Root Web separates Web and Android runtime logs and can inspect sanitized detail; Web manual send is available there. Android keeps manual log send from its native log surface.
- `Nhân sự & tài khoản`: create/filter/manage actions remain role-safe and the Picker bulk lifecycle remains unchanged.


## Account provisioning and passwords

- ROOT → creates/manages ADMIN and REPORTER with an explicit password chosen at creation/change time.
- ADMIN → creates/manages REPORTER with an explicit password chosen at creation/change time.
- PICKER → provisioned from configured HR Sheet by Mã nhân viên.
- Only newly provisioned PICKER accounts use the protected Owner-defined Picker default password runtime secret; plaintext is never stored in GitHub.
- Managed password maintenance uses direct password replacement, not reset-to-default.
- Changing HR source does not automatically disable/delete old Picker accounts.
- Existing disabled Picker stays disabled during later HR sync until explicitly reopened.
- Picker deletion removes the account identity while historical report/audit records remain.
- HR synchronization is Preview → explicit Apply.

## SKU import

- Input: Excel `.xlsx`.
- Normal supported operating range: 10,000–50,000 rows.
- Extract only SKU + product name.
- Identical duplicate SKU/name rows merge.
- Same SKU with conflicting names inside one file requires explicit resolution.
- Existing SKU with changed product name requires explicit Admin/Root confirmation.
- Old SKUs absent from a later file remain.
- Large imports use bounded idempotent chunks/retries.

## Realtime workflow

- Every realtime lifecycle event has a monotonic sequence.
- Clients remember the last applied sequence for the authenticated session.
- A normal frame patches/refreshes only the affected operational entity/view.
- If a gap is detected, client requests bounded delta events after `last_seq` and applies them in order.
- Full authoritative reconcile is fallback after reconnect/gap recovery failure, not page reload logic.
- Database remains the source of truth; WebSocket/FCM are delivery channels only.

## SLA workflow

- Admin/Root configures three integer minute thresholds with strict validation: `warning < escalation < auto_skip`.
- The automatic-Skip switch is independent from the numeric third threshold and may be enabled/disabled.
- Automatic-Skip mode is either `FIRST_REPORT` (one batch deadline from the first report) or `PER_PICKER` (each Picker deadline from that Picker's own report).
- If timing has never been configured, product says so; legacy two-threshold configuration never silently enables automatic Skip.
- Server computes timing from authoritative timestamps; client clocks are presentation-only.
- Typical pending state vocabulary remains `UNCONFIGURED`, `NORMAL`, `WARNING`, `ESCALATED`.
- On a due enabled automatic deadline, service may create `SKIP_ALLOWED` with `resolution_source=SYSTEM_TIMEOUT`. Picker does not gain Reporter/Admin resolve permission.
- In `PER_PICKER`, a timed-out Picker gets its own Skip result while the batch remains pending for other active Pickers; that Picker no longer contributes to affected-active count and cannot create a duplicate open report for the same SKU episode.
- When the final active Picker is timed out, the batch finalizes as `SKIP_ALLOWED`; the normal five-minute correction-to-`HAS_STOCK` window remains.
- First D070 activation, re-enable after disable, or mode switch is non-retroactive for pre-existing work; only newly assigned D070 deadlines are automatic.
- Disabling automatic Skip cancels not-yet-fired automatic deadlines.
- No processing-extension action exists in D070.

## Data lifecycle

- Operational authority: Worker + InventoryCore SQLite.
- Detailed hot retention target: about 60 days.
- Unresolved/pending data survives retention until handled.
- Long-term archive is batched to Drive/Sheets; no per-event hot write to Google.
- Realtime event sequence, critical ACK and recurrence/version records are retained/audited according to their associated operational lifecycle and archive policy.

## Open workflow decisions

Read `docs/OWNER_DECISIONS.md` open-decision table. Do not invent behavior for SKU-reset confirmation semantics, multi-device/session policy, Stable Root MFA/recovery, final Reporter dashboard/export scope or Stable password hardening.


## D071 immediate Web action feedback

- Reporter `Có hàng` and `Bỏ qua` keep their explicit confirmation rules.
- After the final confirmation, Web closes the modal and marks that batch as processing immediately; the authoritative service mutation continues asynchronously from the UI's perspective.
- Success is shown only after the service confirms the mutation. Failure clears the pending state and shows an error toast; no offline/fake success is allowed.
- Do not synchronously chain a complete Reporter queue reload after the mutation. Authoritative realtime refresh/reconcile updates the background state, with concurrent operations loads coalesced rather than multiplied.
- This interaction rule changes perceived responsiveness only; server RBAC, idempotency, result targeting, ACK and correction semantics remain authoritative.


## D072 — quota-first system surface exclusion

For Admin/Root Web, D072 overrides earlier navigation/workflow text that exposed `Trạng thái hệ thống`.

- `HỆ THỐNG` contains only `Nhật ký`.
- There is no normal business workflow for system/provider usage monitoring.
- Direct legacy aliases `system`, `devices` and `versions` are not routable.
- Lightweight header connectivity/realtime state remains informational and does not run provider-usage collection.
- Support diagnostics remain available through bounded/redacted runtime logs.


## D073 — Picker Xác nhận lấy hàng transport POC

This is a bounded Beta transport test, not the final WMS workflow.

- Picker keeps the existing Báo hàng workflow unchanged.
- Picker gets a second compact function named **Xác nhận lấy hàng** with exactly five numeric Picklist-suffix digits.
- During D073 POC, pressing the action creates only a relay probe and waits for an Agent ACK. It must never claim that a company order was confirmed.
- The Windows Agent runs as a normal user, may be paired while the laptop has normal Internet, and must keep working through Google/Firebase when the laptop is switched to Office if that network permits the required Google endpoints.
- No WMS page/API/session automation is allowed in D073 POC.
- Multi-Agent primary selection, lease/failover and WMS reconciliation are future work after transport PASS.
- Báo hàng remains online-only on the canonical Worker/InventoryCore path; D043 remains fully active.


## D074 — Relay field repair and Picker split tabs

- D073 remains a transport-only Beta POC; no WMS lookup, click, confirmation or mutation exists in this phase.
- Picker has two bottom-pinned operational tabs: **Báo hết hàng** and **Xác nhận đơn**. Only one panel is visible at a time.
- **Xác nhận đơn** accepts exactly five numeric Picklist-suffix digits; the send action is enabled only when five digits are present and Enter/Done may submit.
- Picker density is reduced from the D073 first pass: smaller headings, shorter inputs/buttons and tighter vertical spacing while preserving touch usability.
- Relay authorization/path identity is the Firebase ID-token subject (`sub`) on both Android and Windows; application `user_id` must not be used as the RTDB security path key.
- Windows Agent differentiates network reachability from RTDB authorization: HTTP 403 is reported as RTDB permission/auth failure, not generic Office network failure.
- Windows Agent writes a bounded local diagnostic log for each run with network/proxy/HTTP timing/state information and automatic redaction of passwords, bearer tokens, JWTs, refresh tokens, API keys and query auth values.


## D075 — Shared Picker queue and ADMIN Agent identity

- All Picker accounts use one Beta relay queue: `relay_poc/jobs/{request_id}`.
- A Picker may create/read/delete only its own request. The request stores immutable `picker_uid` and `picker_user_id` for correlation.
- Windows Relay Agent login accepts only a real application account whose `base_role=ADMIN` and effective `role=ADMIN`. ROOT, REPORTER and PICKER logins are rejected.
- The Agent listens to the shared queue and returns POC ACK metadata: ADMIN user id, Windows machine name, persistent local Agent instance id, SSID and timestamps.
- For the POC, ACK is first-writer-wins: once a job is ACK, later Agents may not overwrite ownership.
- This identity becomes the audit basis for the future real confirmation workflow; D075 itself still performs no WMS action.
- Agent auto-update uses dedicated GitHub prereleases `relay-agent-vN`; successful download must pass SHA-256 verification before the portable EXE self-replaces and relaunches.

## D078 — ADMIN Agent transport diagnostics

- Relay Agent keeps real ADMIN authentication.
- Diagnostics are read-only and available after ADMIN session restoration/login.
- Buttons: Firebase Auth, RTDB, Firestore, Apps Script, Sheets, Drive, Test tất cả.
- Test tất cả runs the same probes sequentially and writes one compact summary line for field handoff.
- Diagnostic probes never confirm an order, never mutate WMS and never bypass corporate network policy.

## D080 — Agent ↔ Supra WMS read-only POC

D080 is a separate readiness step inside the Picker confirmation workstream while the physical PDA ↔ Agent Office test is paused.

- Windows Agent remains a real base-role ADMIN workstation identity.
- The normal session-refresh flow does **not** require F12 or manual Copy as cURL. Agent opens a dedicated Microsoft Edge WMS window with loopback-only DevTools, and observes only outgoing requests to the allowlisted Supra API host from that Agent-owned browser context.
- When WMS itself requires login, the user completes that login interactively. Agent does not scrape/decrypt the normal Chrome/Edge profile and does not store the WMS password.
- Required HY1 request-session values are captured into Agent RAM only. The dedicated browser profile may retain ordinary browser login state under Edge's own storage/security behavior, but Agent never serializes raw WMS request headers/session values into its config/log/GitHub.
- Agent tests WMS UI reachability independently from project Internet/Google/GitHub status.
- The only D080 API business probe is signed read-only `GET /sft3-hy1/api/v1/warehouse/zones`.
- Network route discovery may use Windows/system proxy, environment proxy, direct route and the registered corporate proxy fallback. A corporate filter response is reported, never bypassed.
- Transport errors/HTTP 407 may advance to another route. A real HTTP response such as 400/401/403/429/5xx proves the server/proxy path was reached and is classified rather than hidden by arbitrary route switching.
- If the API returns an expired-session response, Agent may automatically reopen its dedicated WMS browser and recapture once.
- D080 does not load/search Picklists, confirm/click orders, or call any WMS mutation endpoint. Real confirmation logic remains deferred.
- D078 PDA ↔ Agent Office transport testing stays pending until Owner is physically back on the company network.
- Stable remains untouched and OWNER-GATED.

## D082 — Read-only Picklist existence check

Current home-test workflow:
1. Picker/PDA remains on the already implemented Internet/RTDB relay; no Office/LAN transport change is made in D082.
2. Picker opens `Xác nhận đơn`, enters exactly five numeric trailing Picklist digits and presses `KIỂM TRA PICKLIST`.
3. Agent receives the bounded relay job. A real SUPRA Inventory base-role ADMIN session is still required.
4. If no valid HY1 WMS session exists in Agent RAM, Agent does **not** open a browser from the remote PDA request. It returns `WMS_SESSION_REQUIRED` (or `SESSION_EXPIRED`) so the workstation operator can authorize login explicitly.
5. With a valid HY1 session, Agent sends only the signed read-only Picklist-list GET and compares the trailing five digits against Picklist identity fields.
6. PDA renders `CÓ PICKLIST` for `FOUND`, `KHÔNG CÓ PICKLIST` for a supported schema with no match, and a distinct error/session/schema message otherwise.
7. D082 never confirms, skips, edits, clicks or mutates a Picklist. The supplied WMS confirm page is reference-only.

Office sequencing is unchanged: D078 remains paused until Owner is physically at company; D082 success over the home Internet relay is not evidence that Office transport works.

## D084 — all-date PickListCode lookup

- PDA still sends exactly five numeric trailing digits.
- Agent performs only the registered signed read-only Picklist-list GET.
- WMS filter has no date restriction: `FromDate`, `ToDate`, and `Content` are empty.
- Agent requests 100 records per page and continues through pages until an exact match is found or the complete result set is exhausted.
- Only exact field `PickListCode` is authoritative. Expected code shape is `PL` followed by digits; compare only its final five digits with the PDA input.
- A malformed/unknown schema or stalled pagination fails closed; it must never be converted into `KHÔNG CÓ PICKLIST`.
- No confirmation/mutation is added.

## D085 — Picker lookup, sticky Agent ownership and failover

For `Xác nhận đơn`, transport selection remains pending D078; the currently deployed Beta relay is only the temporary carrier.

1. A real ADMIN Windows Agent restores its SUPRA Inventory session and tries to restore/validate an authorized WMS session from the dedicated browser profile.
2. WMS-ready Agents participate in one sticky active-Agent lease. One active Agent owns all lookup work; standby Agents remain idle for WMS work.
3. The active Agent preloads the complete D084 all-date exact-`PickListCode` list into RAM.
4. PDA submits exactly five digits only when a healthy processing Agent exists. If none exists, lookup stops and the Picker is instructed to go to the specialist desk.
5. Cache hit returns FOUND without a WMS request.
6. Cache miss with cache age <=10 seconds returns final NOT_FOUND from the fresh cache. Older cache triggers one shared refresh; concurrent misses join the same in-flight refresh.
7. A final NOT_FOUND increments the Picker account strike state. Three within 60 seconds lock lookup for 5 minutes, then 30 minutes, then 60 minutes for third/subsequent lock episodes. FOUND clears the current strike count; non-business errors never count.
8. If active Agent heartbeat disappears for 10 seconds, one standby becomes active, PDA displays `Đang chuyển người xử lý...`, and the new active Agent resumes pending/switching jobs.
9. No WMS-ready Agent after failover means the Picker is instructed to go to the specialist desk.

A future confirmation adapter may only be added after a separate explicit Owner authorization of the exact mutation endpoint/contract. Until then the flow ends at read-only existence result.

## D086 Windows Agent local workflow

1. Restore/validate the real SUPRA Inventory ADMIN application session.
2. Read the current Windows user's DPAPI-encrypted WMS session file.
3. Validate it through the approved read-only WMS path and preload the complete all-date Picklist cache.
4. If validation/preload succeeds, become WMS-ready without opening the browser and renew the encrypted file.
5. If the saved session is absent/unusable, clear it and locally open the dedicated WMS browser so the authorized operator can re-establish WMS access; then preload/renew.
6. Remote PDA lookup never opens the WMS browser.
7. Normal operation stays background/tray-first. Deliberate shutdown requires current ADMIN password verification; unexpected main-process exit may be restarted by the user-mode watchdog.
8. D085 sticky ACTIVE/STANDBY ownership and 10-second failover remain unchanged. D078 transport selection remains pending and no WMS mutation is authorized.



## D087 Agent observability workflow

1. Agent restores its approved ADMIN/WMS state as defined by D086.
2. Main window may be minimized to the Windows taskbar without exiting; deliberate exit still uses protected ADMIN authorization.
3. Local overlay presents Laptop health and Agent operational state without provider monitoring.
4. Agent publishes only lightweight online-presence metadata globally. Per-machine PDA request/response counters remain local.
5. Support review uses the separate PDA-Agent audit log for operational correlation and the technical-AI log for fault/performance diagnosis.
6. D085 sticky ownership/failover and read-only Picklist lookup remain authoritative; no WMS mutation is added.

## D088 — Admin/Root tools and session workflow

Admin/Root Web:
1. Open **HỆ THỐNG → Công cụ**.
2. Review the current **Agent Auto Confirm Pick Pack** release information.
3. Download the official Agent executable directly from the project GitHub release.
4. Use a real ADMIN application account inside Agent; ROOT/REPORTER/PICKER are not valid Agent identities.

Web/Android account session:
1. A valid saved session is restored on reopen.
2. A new Web or Android login for the same account becomes the only current interactive session.
3. Any older Web/Android session fails closed and returns to login when it next uses authenticated API/refresh.
4. Agent logins are excluded from this single-interactive-session replacement because multi-Agent standby/ACTIVE operation is separately authorized by D085.

## D092 — Picker `Xác nhận lấy lại đơn` workflow

1. Picker opens `Xác nhận đơn` and enters exactly five numeric trailing digits of the Picklist.
2. Android creates one authenticated Firestore request. If no Agent claims a still-`PENDING` job within the bounded wait, the request is cancelled conditionally and Picker is instructed to go to the specialist desk.
3. Only the sticky WMS-ready ACTIVE Agent processes jobs. Standby Agents do not touch WMS work; a leader failure may elect another Agent after the D085 10-second threshold.
4. Agent checks the persisted account anti-spam state. A locked Picker receives `PICKER_LOCKED` without WMS work.
5. Agent reuses the D084/D085 exact trailing-five lookup/cache. Only a final truthful NOT_FOUND increments strikes. FOUND resets the current strike window.
6. After FOUND, Agent resolves the **full exact `PickListCode`** using the same D084 all-date, `Content=""`, 100-row paging rules. Zero/multiple/malformed candidates fail closed.
7. Before WMS mutation, Agent claims a cross-Agent Firestore confirmation guard for the full code fingerprint. An existing confirmed guard returns idempotent success without sending another WMS POST. An uncertain/in-progress guard stops automatic retry.
8. Only then Agent calls the authorized `confirmSkipItem` POST contract. No other WMS mutation is allowed.
9. WMS success returns: `Đã xác nhận lấy lại đơn. Hãy quay lại app SFT / SFT 3 để tiếp tục`.
10. Session/network/schema/permission/uncertain-confirmation errors never count as wrong Picklist input and are returned as bounded business-safe messages.

While a request is `PROCESSING`, Android must not delete it merely because the local wait expires. A timeout after processing begins is fail-closed: instruct the user not to press again and to verify on SFT / SFT 3 through the specialist desk.

## D095 — Split Picker network paths

The Picker application contains two independent online operational paths:

### Báo hàng
- PDA uses its normal Internet connection.
- Submission remains `InventoryApi.createPickerReport(...)` to the authoritative Cloudflare Worker + InventoryCore SQLite service.
- Báo hàng does not wait for, discover, or depend on any Windows Agent.
- Existing realtime/result/acknowledgement behavior remains unchanged.

### Xác nhận đơn
- PDA also uses its normal Internet connection, but the request carrier is authenticated Cloud Firestore rather than the Báo hàng Worker mutation path.
- Picker creates one `ANDROID_CONFIRM_V1` job and polls only its own document.
- The single ACTIVE Agent polls/claims Firestore work. The Agent may be connected through normal Internet or through the company Office network.
- Windows default/system proxy handling belongs only to the Agent's outbound Firestore transport; the PDA never needs Office-network access.
- A still-`PENDING` request is retained for the full 120-second bounded wait. At 30 seconds the UI may report that Agent has not yet received it, but must continue waiting instead of deleting it.
- At terminal timeout, conditional cleanup may delete only a still-`PENDING` document. `PROCESSING` is never deleted or automatically resent.
- Confirmation transport must not call `/api/picker/reports`; normal Báo hàng continues independently if confirmation transport is unavailable.

This separation is a product invariant. A failure of Xác nhận đơn/Firestore must not break or reroute Báo hàng.


## D097 — Xác nhận đơn request-driven HA

D097 supersedes the D085/D092 heartbeat wording for the Firestore confirmation carrier only.

- Agent roles are PRIMARY, STANDBY and FROZEN.
- PRIMARY polls pending confirmation work every 5 seconds.
- STANDBY polls every 10 seconds and may promote only for a request aged at least 10 seconds.
- FROZEN Agents do not poll the business queue.
- Normal PDA → Agent → PDA target is within 10 seconds.
- PDA shows failover guidance from 10 seconds and gives terminal specialist-desk guidance at 30 seconds.
- Firestore transport/network failure alone does not demote an Agent role; network recovery revalidates role before new work.
- Jobs older than 30 seconds are not started as new automatic WMS work.
- Firestore job state is PENDING → ACK. There is no PROCESSING write.
- Conditional ACK plus the full-PickListCode confirmation guard prevents duplicate mutation across Agent races.
- The authorized WMS endpoint, exact resolver, Status=true success rule, anti-spam business thresholds and fail-closed uncertain behavior remain unchanged.
- Báo hàng remains completely independent on Worker/InventoryCore.
- Stable remains untouched.

## D101 — Specialist PickList search cache semantics

- For PDA five-digit confirmation lookup and Agent specialist 3–5 digit search, a cache HIT may return immediately.
- A cache MISS is provisional. Before the system may return final `NOT_FOUND`, exactly one WMS snapshot refresh must be attempted through the existing single-flight coordinator, then the query is evaluated against the refreshed snapshot.
- Only final post-refresh `NOT_FOUND` may feed wrong-input/strike handling. WMS/session/network/permission/refresh uncertainty is not a wrong PickList input.
- Manual specialist search still requires explicit full PickListCode selection and uses the existing one-write confirmation guard; it never ACKs an Android job.
## D102 — Agent daily operating window and role convergence

- Agent top-level workflow starts at **Tổng quan**, where Hệ thống Agent, Hệ thống Supra and specialist PickList handling remain on one page.
- At 21:30 Asia/Ho_Chi_Minh, an undecided Agent starts a five-minute repeating warning cycle asking whether operations continue after 22:00.
- CONTINUE keeps Agent business processing enabled through the night; STOP schedules business pause from 22:00 and stops further warnings for that night.
- If no answer exists by 22:00, business processing pauses by default but the Agent process remains alive. A later CONTINUE resumes business processing; 05:00 always returns to normal daytime behavior.
- D097 confirmation flow is preserved. PRIMARY handles immediately, STANDBY remains the 10-second request failover path, and FROZEN never polls business jobs.
- Multi-Agent role metadata performs a bounded startup convergence burst and then low-frequency role refresh. This improves role-display convergence without turning presence into a fast liveness heartbeat.

## D104 — Multi-PickList specialist and PDA batch workflow

- Manual specialist input may contain 1–10 comma-separated 3–5 digit fragments. Normalize whitespace and duplicates before lookup.
- Search all normalized fragments against one PickList cache snapshot. If one or more fragments miss, perform at most one shared single-flight WMS snapshot refresh, then repeat the whole multi-search once.
- Render the deduplicated union of full PickListCodes, bounded to 50 rows. Every row keeps its own Xác nhận action.
- Show **Xác nhận tất cả** only when >=2 result rows are visible. The action targets exactly those visible full codes; a single-row result does not show the bulk action.
- Before any manual batch mutation, acquire the existing per-code Firestore confirmation guard for every candidate. Exclude already-confirmed or uncertain candidates. Send acquired codes to WMS in chunks of at most 10.
- For PDA work, use only jobs already returned by the existing poll. The PRIMARY/STANDBY cadence is unchanged. Group up to 12 eligible jobs for shared cache lookup, one multi-suffix exact-resolve scan and WMS confirmation chunks of at most 10 exact codes.
- Each PDA job still receives its own conditional ACK. An uncertain WMS batch result leaves affected guards fail-closed and is not replayed automatically.

## D105 — Four-digit Picker confirmation workflow

- Picker opens `Xác nhận đơn`, enters exactly four numeric trailing PickList digits and submits once.
- After submit, the action remains disabled/dim until a terminal result or exception is returned. Text edits during the in-flight request do not create another request.
- New four-digit jobs reuse the existing Firestore request/listener path, anti-spam and per-job ACK.
- Agent treats the suffix length as authoritative for exact trailing comparison. A 4-digit job matches only full PickListCodes ending in those 4 digits. Multiple candidates return ambiguity and cannot call WMS confirmation.
- For rollout safety only, Agent/Firestore may continue accepting old 5-digit jobs from beta-vc62 while beta-vc63 is being installed.
- Specialist Agent manual search terms are 3–4 digits. D104 comma multi-search, row-specific Xác nhận and conditional Xác nhận tất cả are preserved.

## D108 Picker shortage interaction

For Picker shortage reporting:

1. The SKU field accepts digits only. Suggestions begin at three digits.
2. Selecting an exact/suggested SKU commits that SKU, clears the suggestion list and visually marks the selected-SKU block.
3. Suggestions remain suppressed while the input still equals the committed SKU. Editing the input clears the committed selection and starts a new bounded search when at least three digits remain.
4. The shortage action is labeled **Xác nhận** and is ready only with a committed valid SKU plus existing online/mutation readiness.
5. The report-history list is titled **Danh sách SKU đã báo hết hàng** and uses semantic status backgrounds. Do not expose the configured automatic timeout clock/deadline to Picker.
6. A− / A+ modifies presentation only. The locally persisted per-user scale must never change SKU values, business timers, API behavior, realtime subscriptions or server quota.

## D110 Android Reporter operational flow

D110 supersedes the older Android-only confirmation wording where it conflicts; Web behavior is unchanged.

- Android Reporter opens directly into a pinned four-tab operational view: **Đang xử lý**, **Đã có hàng**, **Cho phép skip**, **Picker đã thu hồi**.
- **Đang xử lý** keeps the existing authoritative queue priority/order. Each row shows SKU, elapsed minutes, product, affected Picker count, SLA state and report time.
- **Đã có hàng** and **Cho phép skip** are direct row actions immediately below the SKU. No intermediate Android confirmation dialog is shown for these two primary resolutions. A batch currently being submitted is locally locked against duplicate taps.
- Tapping a pending row outside the two primary buttons may still open Picker/batch detail. The existing Skip→Có hàng correction flow and correction window remain unchanged.
- Warning and overdue presentation is local only: warning = light yellow, overdue = light red. Business authority remains service-side.
- The Reporter minute clock is derived from `server_now`, `first_report_at`, `warning_at` and `escalation_at`; it advances locally and does not poll the service.
- Android accepts only PICKER and REPORTER identities. ADMIN/ROOT remain Web-only for application UI until a later Owner decision; ADMIN Agent remains a separate authorized client channel.

## D111 — Android daily compact Reporter/Picker workflow

D111 applies only to Android App/PDA presentation and scoped read projections.

- Reporter exposes per-user A−/A+ scaling and keeps the selected operational tab while rerendering.
- A pending Reporter resolution is a two-step human action: tap **Đã có hàng** or **Cho phép skip**, then explicitly confirm. No service mutation may occur before that confirmation. The existing per-batch mutation lock remains.
- Reporter result rows rely on the selected tab for outcome context and therefore do not repeat the outcome or Picker acknowledgement counts.
- Android Picker history = reports from the current Asia/Ho_Chi_Minh business day plus any older ticket that is still open and unresolved.
- Android Reporter pending = all unresolved batches regardless of report date. Reporter HAS_STOCK / SKIP_ALLOWED / CLOSED history tabs = batches first reported during the current Asia/Ho_Chi_Minh business day.
- Realtime remains authoritative. The local Reporter minute clock remains presentation-only and performs no API/provider call.
- Web workflows and Stable remain unchanged; Stable is OWNER-GATED.

## D112 — Agent specialist manual lookup and authenticated persistence

- Manual specialist lookup accepts 1–10 comma-separated numeric terms; each term is 3–20 digits.
- A term matches only full PickListCodes whose trailing digits exactly equal the entered term. One match is actionable; zero is NOT_FOUND; more than one is AMBIGUOUS and cannot be confirmed until the user enters more digits.
- The manual rule is independent of the Android confirmation carrier. Android remains current four-digit input and Firestore keeps the accepted four/five-digit rollout guard.
- Before ADMIN login, the Windows Agent may close normally. Once a valid ADMIN runtime is active, protected exit and the user-mode watchdog are armed. Explicit logout/authorized exit/update/shutdown suppress restart.

## D113 — Reporter correction and presentation refinement

- REPORTER/ADMIN/ROOT resolution authority is unchanged.
- A `SKIP_ALLOWED` batch may be corrected to `HAS_STOCK` only when the global D113 correction switch is enabled and current server time is not later than `first_report_at + skip_to_stock_minutes`.
- The correction window is not restarted by pressing Skip. Repeated reports in the same pending batch keep the original batch `first_report_at`.
- Reporter result history exposes the authoritative resolver identity when available so Android can render **Invent phản hồi lúc HH:mm bởi <người xử lý>**. `SYSTEM_TIMEOUT` is represented as **Hệ thống** rather than inventing a user.
- Picker/Reporter Android display-scale reset is presentation-only; it does not change role, business state or server data.


## D114 — Unified PickList confirmation workflow

D114 supersedes the D105/D112 suffix-length carrier details where they conflict.

- PDA submits one numeric suffix at a time, 3–20 digits. Agent manual search may submit 1–10 comma-separated terms, each 3–20 digits.
- All search/resolve stages compare only the exact trailing digits of the full PickListCode. Middle-substring matching is forbidden.
- PDA 0 matches = NOT_FOUND. PDA 1 match = existing guarded WMS confirmation path. PDA 2+ matches = AMBIGUOUS_PICKLIST, no WMS mutation, and a bounded list of matching full PickList codes is returned.
- Android displays ambiguous full PickLists as separate rows with a row-specific confirmation button. Only one selected PickList can be sent at once. Selection requires an explicit warning confirmation; cancel performs no send.
- A selected full PickList is re-submitted through the same Firestore → PRIMARY Agent → exact-resolution → confirmation-guard → WMS path using its full numeric tail, so the final mutation remains uniquely resolved and server/Agent guarded.
- Agent keeps multi-term/multi-row specialist capability and conditional **Xác nhận tất cả**. PDA never receives a multi-confirm action.
- Result codes are rendered through aligned professional copy on Android and Agent; do not expose a generic success/failure sentence when a specific terminal reason is known.


## D115 — Fast confirmation UX

- Picker confirmation keeps the D114 exact trailing-suffix and ambiguity-selection workflow.
- Cleanup/retention work is never allowed to delay the Picker’s new confirmation send.
- While a healthy PRIMARY is available, the intended round trip from send to terminal result is under 5 seconds.
- At 10 seconds without terminal result, Android uses neutral waiting/failover copy rather than declaring the PRIMARY inactive without evidence.
- At 30 seconds, Android performs one final authoritative server read before showing the specialist-desk fallback.
- ACK-delivery recovery is transport-only: it must never cause the Agent to repeat a WMS confirmation mutation.

## D116 — Admin/Root catalog and account workflow

- Opening **Danh mục SKU** loads current catalog metadata plus a bounded first page. Search is explicit by SKU/product name; import remains a separate controlled mutation.
- Opening **Nhân sự & tài khoản** does not imply every account is bulk-manageable. Bulk selection is Picker-only and can span the full Picker set while carrying explicit per-Picker exclusions.
- Selecting all Picker does not lock individual Picker checkboxes. Unchecking one Picker removes that Picker from the eventual all-set mutation even across the backend boundary.
- ROOT/ADMIN/REPORTER are never swept into Picker bulk actions. ROOT protection is visible and server-enforced.
- Reporter/Root/Admin operations detail shows affected Picker rows automatically for the selected shortage batch from the existing cached/prefetched detail request; no additional polling loop is introduced.

## D117 — Agent relay availability and HA workflow

### Automatic PDA confirmation relay

- Carrier remains authenticated Firestore. Office-provider research is closed unless Owner explicitly reopens it.
- One Agent is PRIMARY, at most one is STANDBY, all others are FROZEN.
- PRIMARY business queue cadence is 4s idle and 2s hot for a bounded 15s period after work is found.
- STANDBY/FROZEN never poll the business queue. STANDBY watches only the current generation PRIMARY lease.
- PRIMARY renews its generation lease every 7s. Missing/stale lease for 10s triggers proactive STANDBY takeover even with zero queued requests.
- Takeover performs one read-only WMS session probe, creates a new generation, starts a new generation lease and selects a replacement STANDBY best-effort.
- Before any automatic WMS mutation, PRIMARY verifies the current role + generation. Stale generations fail closed.
- Automatic relay ignores jobs older than the 20s terminal window and never replays an uncertain WMS mutation.

### Relay schedule

- Normal relay window is 06:00 inclusive through 22:00 exclusive, Asia/Ho_Chi_Minh.
- From 21:30, PRIMARY asks every 5m whether to continue beyond 22:00.
- A CONTINUE decision grants one hour past the upcoming boundary. During an active extension, the next decision cycle starts at each HH:30.
- STOP or no answer at a boundary freezes the whole PDA relay fleet.
- Frozen relay means no lease, no business queue polling and no PDA automatic processing. The Windows Agent process stays alive.
- Outside the relay window, direct/manual specialist search and confirmation remain usable when Agent auth and WMS are usable.
- A frozen Agent may start the relay early before 06:00; the confirming machine becomes PRIMARY and the shared override lasts until 06:00, when normal scheduling resumes.
- Shared decisions use the existing Firestore relay coordination resource and do not introduce a new provider/collection.

### D117 final hardening

- PRIMARY schedule decisions are copied into the generation lease immediately; STANDBY consumes the schedule fields from its existing lease read.
- FROZEN has zero PDA business polling. Outside the normal relay window it refreshes only the shared role/control document every 30s so an early-start command can rebuild standby topology without leaving HA absent for minutes.
- After exact resolution and guard acquisition, automatic work is rechecked against the 20s window.
- Immediately before each WMS confirmation POST chunk, PRIMARY revalidates role + generation. Fence loss stops remaining WMS mutation, safely releases untouched guards and leaves jobs un-ACKed for the valid PRIMARY.

## D118 — Fleet schedule decision workflow

- Overtime prompts are visible on every authenticated online Agent during an unresolved decision window; PRIMARY ownership is irrelevant to who may submit the schedule choice.
- A schedule choice from STANDBY/FROZEN changes only shared operating schedule state. It must never claim PRIMARY or mutate WMS.
- Schedule writes use optimistic compare-and-set against the existing Firestore roles document. The first authoritative decision for a schedule-key/boundary wins. A conflicting later click refreshes and displays the already-authoritative decision.
- PRIMARY remains the sole automatic PDA→WMS executor and must reconcile shared schedule state before a boundary. D117 lease/generation/failover rules remain unchanged.

## D119 — Protected additive roles and operating workflows

- Display `ADMIN` as **Quản trị Invent**. Add `PICKPACK_ADMIN` as **Quản trị Pick Pack**.
- Quản trị Pick Pack may manage Picker personnel, manual/catalog SKU workflows, read shortage operations and reporting/export, and bounded Picker-contact tools. On Windows Agent it may perform the normal PickList lookup/confirmation workflow and Agent SKU synchronization/update under the existing HA/WMS guards. It may not perform Báo hàng `HAS_STOCK`, `SKIP_ALLOWED`, correction, SLA/auto-skip timing changes, Root reset or Invent/Root account management.
- Android ADMIN renders only the Reporter operational surface; Root remains Android-denied. The service capability check is authoritative.
- Reporter/Quản trị Invent pending queue is oldest-first. Picker own history is newest-first; resolved history remains newest-first.
- Agent online-Picker list contains only users with a valid Android session plus registered Android notification device. Logout, same-channel replacement, disable and expiry remove the user.
- Online-Picker presence is independent of Xác nhận đơn history.
- Agent UI after authenticated login hides credential inputs and uses compact responsive Overview sections: Agent fleet (max five visible), Supra, PickList (max five visible), and online Picker list.
- D118 confirmation, HA, WMS guard, scheduling and no-offline semantics remain protected and unchanged unless separately approved.

## D120 — Agent/Supra session switching and Picker workspace workflow

### Agent session
1. Successful Agent authentication hides credential inputs but keeps **Đăng xuất** and **Chuyển xuống nền** available.
2. Agent logout stops local relay ownership/listening as already defined, clears the saved Agent session plus local WMS session/cache, and returns the Agent username/password/login controls.
3. Logout does not weaken D117/D118 generation/fence rules and does not modify Stable.

### Supra/WMS account
1. When a valid WMS session exists, the Overview displays the captured Supra user when available.
2. **Đăng xuất Supra** asks for the current Agent account password verifier before clearing WMS state.
3. On successful verification, Agent clears RAM/cache, the DPAPI WMS session file and the dedicated WMS browser profile. The next **Đăng nhập Supra** opens the existing browser capture/login workflow so an authorized different Supra account can sign in.
4. Password/session/header values are never logged or committed.

### Online Picker
- Search is local to the already-loaded compact projection and does not add provider reads.
- Background presence refresh updates rows in place while preserving the current visible scroll anchor and hover/search context.

### D120 hotfix — Online Picker lifecycle

- Agent displays a Picker as **online** only when InventoryCore currently has an attached realtime socket whose role is `PICKER` and client type is `ANDROID`, and the same user still has the authoritative current Android session plus enabled registered notification device.
- Android socket connect adds/reconciles the compact presence projection; socket close/error removes/reconciles it. Explicit logout/session replacement/device removal continue to refresh through their existing paths.
- No new per-PDA heartbeat or polling loop is introduced. The existing hibernatable realtime socket lifecycle is the liveness signal.
- Legacy projection payloads that do not declare schema v2 / `ACTIVE_ANDROID_REALTIME` are not displayed by the Agent.

## D122 — Agent recovery and Ca vận hành workflow

- If the saved Agent authentication is definitively no longer valid, the runtime clears the unusable local session and returns the normal Agent sign-in controls. Temporary transport failures stay fail-closed and do not clear a usable session.
- If the Supra/WMS session is definitively expired, WMS readiness/cache is cleared and **Đăng nhập Supra** returns through the existing browser capture flow.
- Manual SKU update always ends with explicit operator feedback, including a successful run where every SKU is unchanged.
- Column auto-size/manual widths are presentation-only and stored locally per authenticated Agent user.
- Existing D118 overtime controls move to **Vận hành → Ca vận hành** for the same management authority. **Gia hạn +1 giờ** and **Kết thúc tăng ca** keep the existing shared schedule semantics.
- **Công cụ** remains focused on App/Agent release download and installation.

## D125 — Office model workflow

### Picker Android
- The normal Picker workflow is Báo hàng only.
- The `Xác nhận đơn` / PickList workflow is removed from the target model.
- The bottom two-tab switcher is removed; the Báo hàng screen is the direct business surface.
- Existing Báo hàng report/withdraw/result/ack rules remain unless separately superseded.

### Inventory resolution
- `Xác nhận SKU` refers to the existing Báo hàng resolution workflow.
- Reporter/Admin role-authorized Có hàng / Cho phép skip and related correction/ack semantics remain server-authoritative.

### Office Windows client
- The Windows Agent becomes an Office Inventory client, not a Supra/WMS automation Agent.
- Non-Office state is lightweight/dormant and limited to local network-state observation plus normal application lifecycle/update behavior approved during implementation.
- On the approved Office network, Office mode exposes the authenticated role's Inventory business functions aligned with Web.
- Office actions travel through approved Firebase/Google bridge mechanisms and are committed/validated by InventoryCore/Worker authority.
- No Office workflow may capture/use a Supra session, query PickLists, confirm PickLists, or read WMS stock/SKU data.

### SKU master
- Operator/Owner-supplied manual file import is the only D125 SKU-update source.
- Existing import validation, dedupe, additive merge and changed-name confirmation remain.

## D126 — Browser-UI PickList workflow

D126 supersedes the D125 workflow changes before D125 implementation.

### Picker Android / PDA
- Keep the currently published `Xác nhận đơn` workflow and bottom navigation.
- PDA continues to submit its PickList suffix through the existing Firestore request channel and receives the existing terminal ACK/result.
- After one Agent uniquely resolves the PickList through the managed Confirm PickList browser, the PDA path does not require a second human click in Agent; the owning Agent performs the guarded browser confirmation automatically.

### Windows Agent
- Keep the released Agent authentication, HA roles, schedule, Picker presence/contact and PickList workspace.
- Replace Supra-session acquisition/API lookup/API confirmation with an Agent-managed browser opened directly to the Confirm PickList page.
- User performs Supra login inside the browser. Agent observes only page/DOM readiness and business DOM content; it does not extract session/auth material.
- Manual search displays unique full PickList matches. Manual mutation still requires the Agent operator confirmation action.
- Initial rendered-table miss permits one exact `Tìm kiếm` UI click and one re-resolution only.
- Confirmation re-validates the exact full PickList row, checks only its row checkbox and clicks only the exact approved `Xác nhận lấy lại hàng` button. Supra then requires the exact second-step dialog **XÁC NHẬN LẤY LẠI HÀNG** / **Bạn có chắc chắn cho phép lấy hàng lại không?**; Agent clicks only the single scoped **Xác nhận** action in that dialog. Missing/ambiguous/mismatched dialog or control fails closed, and **Đóng** is never used as fallback.

### SKU master
- Manual operator/Owner file import remains the only approved SKU-master update source.
- Agent WMS/Tồn Bin SKU sync and the automatic daily SKU job are retired. Automatic SKU update is deferred.

## D127 — Quota-safe Agent / Confirm PickList workflow

### Picker presence
- Picker enters the operational list from the authoritative Android session + realtime socket/device lifecycle, not a one-minute Agent poll.
- Explicit logout/device removal/session replacement exits immediately. Unexpected socket loss receives a 180-second local grace; reconnect cancels it.
- 14:00 is a shift checkpoint only. A valid user may continue across it without re-login. The operational display window is 05:00–23:00; outside it the list is closed unless the existing authoritative overtime window permits continued operation.
- PRIMARY receives lifecycle changes through the bounded existing Firestore relay path; login/takeover/recovery may use one compact snapshot.

### Supra table readiness and confirmation
1. Verify the registered Confirm PickList page and semantic DOM.
2. Verify **Số dòng mỗi trang = 100**. If not, select exact option 100 once and verify the table reload; ambiguity fails closed.
3. Resolve submitted suffixes against visible full `PL+digits` rows.
4. A unique row is ready only when its exact row checkbox exists uniquely and is enabled.
5. If one or more requested suffixes are missing or uniquely present but their checkbox is not ready, the whole batch may click exact **Tìm kiếm** once, then re-resolve all terms.
6. After that one refresh, a still-disabled/unselectable exact-row checkbox returns a Supra rejection without mutation.
7. Immediately before mutation, re-resolve the exact row, checkbox and existing D126 confirmation/dialog guards. No stale row or page-global control is accepted.

### Agent-owned browser
- Preferred path is an Agent-owned WebView2 Fixed Runtime host with its own user-data/profile directory.
- Owned runtime download/update is background and checksum-verified; browser startup never waits on a missing bundle.
- Desktop Edge/Chrome is an explicit operator-selected fallback through its own button; Agent does not auto-switch browser modes.
- Both paths expose only the approved DOM Runtime/Page control surface. Agent does not inspect Network, cookies, headers, tokens or passwords.

### D127 v64 direct Confirm route recovery
- Agent-owned browser startup navigates directly to the canonical Confirm PickList URL. Dashboard-card/warehouse-arrow automation is retired.
- A fully loaded page containing exact visible text **Lưu thông tin đăng nhập** is treated as login-required. Agent shows a concise login warning and does not retry/reload Confirm while that marker remains.
- After the marker disappears, a fully loaded non-Confirm page receives exactly one direct navigation retry to the canonical Confirm URL. An already-authenticated initial redirect to Dashboard receives the same one retry.
- One failed retry is terminal for that cycle: Agent reports that Confirm could not be reached and does not loop. A later exact login-marker cycle or successful READY cycle rearms the bounded retry.
- User credentials stay browser-only. No Dashboard click, screen-coordinate input, session extraction or direct WMS API is introduced.

### D127 v65 cross-host retry refinement
- The current redirected page host is not a prerequisite for the one direct Confirm retry. Dashboard/SSO may be on another company host.
- The retry target itself remains fixed to the canonical Confirm PickList URL; no arbitrary current-page URL is followed.
- Logged-out behavior is unchanged: exact **Lưu thông tin đăng nhập** pauses retry until the marker clears.
- Already-authenticated non-login/non-Confirm pages must be fully loaded and stable for at least 750 ms before retry. After retry, allow a 3-second navigation grace before declaring retry exhausted.
- WebView2 host build 9 is reused. v65 is an Agent/controller-only correction.

## D128 Agent startup/readiness workflow

For the Beta Windows Agent v68, a restored or newly authenticated Agent session is necessary but not sufficient for Confirm-dependent processing.

1. Validate/restore the Agent application session.
2. Ensure preferred Agent-owned WebView2 is running against canonical Confirm in the background.
3. If exact visible **Lưu thông tin đăng nhập** appears, show owned WebView2 and wait for manual Supra login. Never read credential values.
4. After the login marker clears and canonical Confirm becomes READY, hide owned WebView2 again.
5. Only while **Agent session valid + Web Confirm READY** are both true may Confirm-dependent relay/HA/manual PickList operations run.
6. If either prerequisite is lost, those operations pause/fail closed until readiness returns.
7. **Mở trình duyệt Desktop** remains an explicit user-selected alternative. No silent Agent-owned → Desktop fallback is allowed.
8. Main-window resource monitoring is separate from business readiness: when the Agent window is hidden/background, CPU/RAM/resource sampling stops, while normal readiness/business/HA/schedule logic continues.
9. Picklist overlay is independent of resource monitoring and may remain visible in background mode because it renders only existing in-memory counters.

D126/D127 confirmation and browser-security guards remain authoritative. Stable remains OWNER-GATED.



## D129 Agent/browser operating workflow

For Beta Windows Agent v69:

1. Agent authentication restores the preferred Agent-owned Web path unless the operator deliberately stopped it for the current Agent session or explicitly selected Web Desktop.
2. Exactly one managed browser mode exists at a time. Switching Agent↔Desktop closes the current managed process/profile instance before the other mode starts.
3. Stop or switch is a deliberate protected action: show the operational warning, request the current Agent user's password, verify against the existing DPAPI-protected local verifier, then perform the change. Password values are never logged or persisted in plaintext.
4. Agent-owned Web remains background-first. Exact visible Supra login marker may bring it forward for manual credentials. A user may explicitly **Hiện Web** for inspection; **Chuyển Web chạy nền** returns it to hidden operation.
5. Confirm-dependent automatic relay and manual PickList controls require Agent auth + canonical Web Confirm READY. PRIMARY/STANDBY/FROZEN affects automatic PDA relay authority only; it must not disable otherwise-ready direct/manual PickList work.
6. Picker presence remains event-driven. READY renders **Đang hoạt động**; transient unexpected disconnect renders **Mất kết nối tạm thời** for the existing 180-second grace; reconnect cancels grace and hard-leave reasons remove immediately.
7. Shared overtime schedule state is consumed from existing D117 role/lease coordination. Normal UI timers do not create a separate Firestore schedule-read loop. A bounded read after a conflicting explicit schedule submission remains allowed to show the authoritative winning decision.
8. Realtime-listener research for PRIMARY is a separate field POC and is not part of the v69 runtime.

## D134 — Agent/PDA operational workflow

1. Agent authentication starts the compact Firestore fleet listener immediately; Web Confirm readiness is not required for Call/Kick state synchronization.
2. The Agent fleet is bounded to 10 displayed/managed entries. Only PRIMARY polls the business PickList queue; non-primary roles still receive compact fleet Call/Kick/state updates.
3. Picker list columns are **Mã nhân viên / Họ tên / Nguồn xác nhận / Kích User / Liên hệ picker / Kết thúc**. Source is LOGIN or PICKLIST.
4. Kích User requires two explicit confirmations. Successful kick revokes the current Android generation, removes the row across Agents and returns that PDA to login. New login receives a newer generation.
5. Liên hệ picker locks the call action fleet-wide for 60 seconds. The originating Agent may end the active call earlier, but a new call cannot start until the 60-second lock expires.
6. Auto size is controlled only from Hệ thống Agent and applies to all operational grids. Manual widths/window bounds persist per Agent account when Auto size is off.
7. Hiện/ẩn Web Confirm and other protected Web lifecycle changes plus Agent logout require the current Agent password. User-facing Agent identity is the clean login username.
8. Usage reads the server-produced Firestore snapshot. The Agent does not call the Worker Usage endpoint as its normal provider path.
9. Window focus/restore is presentation-only and performs no provider presence/counter read.

## D137 Agent Confirm first-arrival workflow

For any managed Agent path that reaches the canonical Supra Confirm page:

1. Reach Confirm through the existing D127 login/Dashboard recovery path.
2. Treat the first loaded Confirm document as **not operational yet**.
3. Issue one normal browser reload without cache bypass.
4. Wait for the reloaded document to expose the existing unique search control, unique confirm control and table/row surface.
5. Require that post-reload READY state to remain stable for the bounded D137 settle interval.
6. Only then enable manual/PDA PickList search and confirmation.

If the reload returns to login, Dashboard, a partial DOM, or another page, existing fail-closed recovery applies and no PickList mutation is enabled. D137 adds no background polling and does not widen the WMS/browser security boundary.

## D143 operational workflow refinements

### Android startup
- Critical-alert readiness remains a blocking pre-login gate.
- Returning from Android Settings automatically re-evaluates readiness. The operator also has **Kiểm tra cấp quyền** for OEM cases where the visible gate does not advance immediately.
- **Đặt lại mặc định** resets application-side gate/check presentation and routes to Android app Settings; Android system special permissions remain user-controlled.
- The password field may be prefilled from a protected build-time Picker default-password secret and remains masked. No plaintext default password belongs in repository source or logs.

### Web roles
- `PICKPACK_ADMIN` can open/use **Ca vận hành** in addition to its existing approved Pick Pack management/reporting capabilities.
- ROOT permission review may simulate `PICKPACK_ADMIN`.
- ROOT itself is excluded from the managed-user list. A real ROOT may explicitly select/delete managed ADMIN/PICKPACK_ADMIN/REPORTER accounts; Picker bulk lifecycle remains independently role-filtered.

### Agent schedule, Picker state and contact
- Standard automatic PDA relay business window is 05:00–22:00.
- At 21:30, then at each HH:30 preceding an overtime boundary, show one foreground decision: **Tăng ca thêm 1 giờ** or **Đúng giờ về**. Do not repeat five-minute warning spam.
- Without an applicable extension at the boundary, automatic relay work sleeps/deep-hibernates; a later approved extension/regular start resumes through existing HA authority.
- Picker visibility is event-driven from authoritative LOGIN presence and/or valid PickList activity. Logout/revocation/kick removes it. Older sync versions are ignored.
- **Liên hệ picker** opens a choice between the existing direct-call flow and a <=200-character chat. Chat has no shared 60-second call lock, no Agent-side resolve button, and no network ACK from the Picker when they dismiss it.

## D144 — Agent chat and Kích User repair

### Gửi nội dung chat
1. Agent opens an editor that keeps keyboard focus and accepts 1–200 characters; periodic Agent UI refresh timers are paused for the modal and restored after it closes.
2. Send writes the current message to the Picker session-control document and retains FCM only as a compatibility path.
3. PDA displays the full-screen specialist message.
4. Picker presses **Xác nhận** to dismiss locally. Chat has no Agent completion action.

### Kích User
1. Agent writes the Firestore session-control revocation.
2. Agent also requests an authoritative Beta Worker Android-session revoke.
3. Worker sends one best-effort backward-compatible re-login Picker command, then advances Android session generation, clears the Android device/presence state, disables the old notification target and closes Android realtime.
4. Supported clients return to login immediately. Older command-capable clients may at least show the re-login alert; arbitrary older clients without a compatible listener may keep a stale local screen while idle, but after server revocation their previous business session is invalid.

## D149 unified fleet schedule workflow

- Normal automatic replay is 06:00–22:00 Asia/Ho_Chi_Minh.
- Agent is the schedule-decision channel. Any authenticated Agent operator may act at an eligible boundary; the first successful CAS decision wins for the fleet.
- At 21:30, and at each HH:30 while an accepted extension is still active, show one decision for the next boundary. Extension is exactly one hour and cannot pass 05:00.
- No response by 22:00 means sleep by deterministic default; do not write a synthetic STOP solely to encode that default.
- A sleeping Agent between 22:00 and 05:00 exposes **Điều chỉnh tăng ca**. Manual reopen goes only to the next whole-hour boundary, capped at 05:00, while preserving the next scheduled HH:30 decision as a separate boundary.
- From 05:00–<06:00 expose **Bật sớm trước 06:00**. The shared early-start state expires at 06:00, then the normal schedule applies.
- Direct/manual Agent confirmation remains available according to its existing accepted rules during replay sleep.
- All Agents consume the same shared schedule authority. Deep-hibernate Agents must not gain a new schedule listener; they reconcile authority before promotion/business mutation.
- Web shows the shared schedule state and does not create an independent competing overtime authority.
- Android Báo hàng and PickList use the same effective operating window. Shift closure must not force logout merely to represent schedule state.


## D153 Picker online-list quota semantics

- Android LOGIN/session state remains the primary Picker-online authority.
- PickList is only a one-shot fallback signal when the same current Android session is absent from the Agent list.
- Once fallback exists for that session, additional PickLists do not refresh or rewrite Picker presence.
- LOGIN for that Picker replaces fallback. Explicit logout/session revoke/kick removes only matching/older fallback by session generation; transient socket/network loss and unrelated Picker events do not remove it.
- Repeated notification-device registration with unchanged semantic session/device state must not become a Firestore presence heartbeat.
- No D153 optimization changes PickList processing cadence, WMS confirmation timing, critical notification behavior or HA/failover timing.


## D154 unified schedule workflow

D154 supersedes the D149 timing values while preserving its single shared Agent-owned authority.

- Normal automatic replay is **05:45–22:30** Asia/Ho_Chi_Minh.
- Overtime remains bounded by the **05:00** cutoff. The early-start interval is **05:00–<05:45**.
- The overtime sequence is anchored to **22:30 → 23:30 → 00:30 ...**; accepted extension remains shared fleet state.
- An active outside-normal override is visible in Agent as **Đang tăng ca · áp dụng toàn hệ thống đến HH:mm**.
- **Huỷ tăng ca** writes `CANCEL_OVERTIME` and closes the shared override immediately. Android and Web consume the same newer version.
- A sleeping Agent may still use **Điều chỉnh tăng ca**. Repeating the same explicit action may re-project current authority once for recovery; normal Agent UI ticks never publish or poll schedule state.
- Web remains read-only for schedule decisions. Android remains logged in when the business window closes and reconciles schedule state only on login/recovery, FCM, or one blocked PickList attempt.
- Direct/manual Agent confirmation behavior and D150/D153 HA/usage timings are unchanged.

## D155 Picker contractor and shortage capability workflow

- HR Preview/Apply carries Mã nhân viên + Họ tên + Nhà thầu; Mã nhân viên remains the Picker key. Name/contractor changes do not reset account status or Báo hàng capability.
- Newly provisioned Pickers start with Báo hàng enabled. An existing Picker's explicit Báo hàng toggle survives every later HR sync.
- ADMIN, PICKPACK_ADMIN and ROOT may select one/many/all Pickers and explicitly Bật Báo hàng / Tắt Báo hàng. Existing account lifecycle authority remains unchanged.
- A Picker with Báo hàng disabled stays logged in and may continue Xác nhận đơn/PickList. Android locks the Báo hàng tab and does not perform shortage catalog/history/result refresh solely for the disabled workflow.
- Worker/InventoryCore is authoritative on every shortage mutation; a stale/modified client attempting shortage create/withdraw while disabled is rejected.
- New shortage-result delivery to a disabled Picker is suppressed. Existing report/audit history remains durable.
- Capability convergence is Cloudflare-only: Web mutation → InventoryCore SQLite → existing hibernatable WebSocket direct control to targeted PDA. Missed direct frames recover by normal profile refresh on login/resume; no capability polling.
- Contractor on Agent is presentation metadata carried only when the pre-existing Picker presence/Agent sync path already writes. No dedicated provider operation is performed for a contractor-only HR edit.

## D156 Picker default-off and overtime convergence

### Picker account default
- D156 performs one durable migration that sets every existing base PICKER to shortage_reporting_enabled = false.
- Newly created HR Picker accounts also start with Báo hàng disabled.
- After that migration, HR sync updates identity metadata only and preserves a later explicit reporting toggle.
- ADMIN, PICKPACK_ADMIN and ROOT remain the only roles allowed to bulk enable/disable Báo hàng. Account ACTIVE/DISABLED is unchanged.

### Outside normal hours
- Xác nhận đơn/PickList continues to use the accepted Agent/Firestore path.
- Báo hàng uses Worker/InventoryCore authority. If Worker is closed, the backend performs only the globally throttled exact schedule recovery before deciding whether the mutation is allowed.
- A foreground PDA receiving the existing schedule FCM immediately updates local schedule presentation. While closed, Báo hàng remains viewable but send is disabled; Xác nhận đơn remains available.
- Web Ca vận hành remains read-only and reloads on the existing operating_schedule realtime invalidation.

## D157 Agent PRIMARY transfer and Web Confirm session-health workflow

D157 preserves the D156/Agent-v90 Android-to-Firestore contract and changes only the Beta Windows Agent coordination path.

**Queue execution:** only PRIMARY processes `relay_poc_jobs`. The existing REST fresh-PENDING query remains the one business dispatcher. An optional PRIMARY realtime listener may wake the same REST loop; it never performs WMS business work or terminal ACK itself.

**Targeted PRIMARY:** exact logins `tamnv2` and `admin` can open **Chuyển Agent chính**, choose a fresh Web-ready Agent and confirm. The target consumes the bounded handoff request, performs a real D137 Confirm F5/session check locally, then attempts the existing generation/CAS role transition. Until that CAS succeeds the old PRIMARY remains authoritative. Failed/expired/not-ready target requests do not transfer authority.

**Session health:** non-PRIMARY Agents perform a real Confirm reload every two hours only while idle, deferring until at least 30 seconds after work. PRIMARY performs one only after 60 minutes without real WMS proof and at least 60 idle seconds. New PickList activity has priority over scheduled validation. Promotion always performs an immediate target-side validation.

**Protected browser behavior:** D157 must reuse `Page.reload(ignoreCache=false)` and the D137 hydration/readiness barrier. It does not alter WebView2 runtime/profile/cache/flags, login routing or the ordinary passive readiness cadence.


### D157 repair — Agent operational-list visibility

For an authenticated Windows Agent, presentation of synchronized operational lists is role-independent:
- PRIMARY, NEXT_A, and NEXT_B may all view the synchronized Agent/User fleet and active Picker list.
- Being PRIMARY is required only for protected PickList/WMS mutation paths; it is not a prerequisite for list visibility.
- On Agent login or a CLOSED→ACTIVE operational-window transition, the UI first renders already-held in-memory Agent-sync/coordinator data. This presentation transition must not create a new provider polling cadence.
- Existing out-of-hours hiding, D150 deep-agent bounded sync, HA role assignment, and D157 targeted PRIMARY handoff semantics remain unchanged.

## D158 — Agent role health and 05:00 counter day

D158 is Windows-Agent-only; beta-vc92 remains unchanged.

- Immediately after authenticated login/restore, Agent resolves authoritative HA role and renders PRIMARY, NEXT_A, NEXT_B or DEEP without using PRIMARY-only queue-poll state to label a secondary as disconnected.
- PRIMARY health includes coordination plus business transport. NEXT_A/NEXT_B health is based on their own coordination/lease/role responsibilities; DEEP is presented as sleeping/standby rather than falsely offline when its bounded coordination path is healthy.
- Agent-local Nhận/Đã xử lý/Thành công/Lỗi and overlay counters use the business day starting at 05:00 Asia/Ho_Chi_Minh. A sleeping/resumed process detects a changed business-day key before rendering or incrementing.
- A request created before 05:00 but terminally processed after 05:00 belongs to the new Agent display-counter day. This does not alter the immutable Android request/ACK document contract.
## D160 Agent confirmation workflow

- One PRIMARY Agent micro-batch contains at most 15 requests. Arrival does not wait a fixed three seconds merely to fill a batch.
- Agent performs one multi-term WMS lookup and classifies every request independently. READY, true NOT_FOUND, ambiguous, locked, technical-unavailable and checkbox-not-ready are not batch-wide states.
- READY targets are grouped by exact full PickListCode, guarded per unique target, generation-fenced, then selected together. READY and other fast terminal outcomes are ACKed before any deferred checkbox recovery.
- Checkbox-not-ready targets receive at most one shared bounded recovery wave. They do not delay already-terminal fast-lane outcomes.
- A zero/unhydrated WMS table is technical `WMS_DATA_UNAVAILABLE`, not user NOT_FOUND and not a strike.
- Before any final click Agent requires a clean selection: no stale dialog, no foreign checked checkbox and exactly one usable checkbox for every frozen target.
- One WMS bulk wave uses one final confirmation dialog. After the final dialog click, only a **new or content-changed success** surface observed after the click may produce `CONFIRMED`. A fresh error surface is retained as evidence but returns `CONFIRM_IN_PROGRESS_OR_UNCERTAIN` for the whole affected wave because partial provider mutation cannot be ruled out. Reload, dialog close, row presence or row disappearance are not success evidence.
- Every non-success post-click target remains confirmation-guarded and may only be observed/read; it must not be confirmed again.
- Normal target is 5–10 seconds end-to-end with hard product target ≤20 seconds. The mutation-start fence reserves time for WMS final click, terminal evidence and Firestore ACK.
- Android beta-vc92 remains unchanged and continues the accepted D157/D158 request/ACK contract.

### D160 Agent Usage, Logs and history

- `Thông tin Usage` exists only for exact normalized Agent login `tamnv2` or `admin`. For every other Agent account the tab is absent, the 15-minute timer is stopped and no Usage gateway request is sent.
- `Kết nối` is renamed `Cài đặt`; connectivity testing and PickList overlay settings retain their accepted behavior.
- Operational and technical log evidence is unified in one sanitized local stream. Logs are no longer rendered continuously into user-facing audit/technical tabs.
- Cài đặt exposes basic Logs information, local open-file access and manual upload through the existing support-log path.
- `Lịch sử Picker xác nhận PickList` is a local projection of already-received request/outcome data plus already-held Picker metadata. It does not add a Firestore listener, poll, read, write or collection.
- History day boundary is 05:00 Asia/Ho_Chi_Minh and displays time, MNV/user, name, contractor, sent text, result, resolved full PickList and processing time.



### D160 Owner-field repair refinement

- Exact PickList row readiness counts only visible/enabled row checkboxes. Header/select-all/framework checkboxes without a real PickList code are ignored for foreign-selection detection; a selected different real PickList row still blocks the wave.
- Agent Web Confirm is operationally READY only after the real normal reload/F5 path and actual `PL...` data hydration. A visible table/search/confirm shell with zero PickList codes remains unavailable. One bounded real F5 recovery is allowed; no repeated reload loop is added.
- Cài đặt places Logs below the PickList-overlay card and exposes local status, manual send and open-log actions.
- In addition to the existing dirty/size/error/crash lifecycle, Agent seals a delta at 21:45 and after successful overtime continue/stop/cancel/manual-adjust decisions.
- Current-day Picker history converges across the existing HA-trio `agent_sync` stream. History is included only when the existing aggregate-counter change already causes the normal reconcile mutation, so history alone never creates a provider operation. No new listener/poll/read collection is added.
- History includes the existing rate-limit decision's wrong-count and lock level/minutes/until values. No additional rate-limit read is performed.
- Usage automatic refresh is aligned to local clock `:00 / :15 / :30 / :45`; manual refresh remains available and non-authorized Agent logins still have no Usage tab/timer/gateway call.

## D161 — Deferred approved workflow changes

D161 is an Owner-approved requirement collection against the accepted D160 runtime base. These rules are canonical requirements but are **not implementation authorization** until the Owner separately starts D161 implementation.

### Picker reporting capability
- Server/API projection is authoritative for `shortage_reporting_enabled`.
- External client responses use JSON boolean `true/false`; Android remains defensive to legacy numeric/string representations and fails closed only for missing/null/unknown values.
- HR synchronization must not reset an existing Picker's reporting capability.
- New Picker default remains reporting OFF.
- Normal runtime-settings reset must not erase the one-time D156 migration history or re-run the default-OFF migration against existing Pickers.

### Reporter correction
- SKIP_ALLOWED → HAS_STOCK eligibility is server-authoritative.
- Android exposes an explicit correction button only while eligible and shows the remaining time in `MM:SS`.
- The countdown is presentation-only, uses one shared local ticker while the relevant Reporter view is visible, performs no polling/network request, and stops when the view is backgrounded.
- At expiry the button is removed. The final correction API always revalidates server time and returns a clear expired result when the boundary has passed.
- Web and Android consume the same authoritative correction eligibility.

### HR source synchronization
- A verified HR Google Sheet may be synchronized through an event-driven no-Apps-Script path.
- Exactly one newly observed Picker auto-applies after validation.
- More than one newly observed Picker becomes a pending HR batch requiring realtime Web confirmation before apply.
- One existing Picker identity-information change auto-applies; 2–10 changes auto-apply with audit; >10 or >10% require Web confirmation.
- Missing Picker rows never auto-disable/delete accounts.
- Duplicate employee codes, invalid/missing headers or tab, access loss, unreadable/empty source after prior valid data, or >20% source-row loss hard-block the cycle and preserve current users.

## D161 Agent overtime and support-log workflow addendum

Status: Implemented in merged D161 Tranche D; Owner field acceptance pending.

### Shared end-of-day/overtime workflow
1. Normal shared replay authority ends at **22:15 Asia/Ho_Chi_Minh**. D161 replaces D154's 22:30 end and pre-boundary Continue/Stop prompt.
2. At/after 22:15, if no shared override is active, relay is SLEEP. Agent shows the no-extension sleep surface; no provider write is generated merely because the UI remains open.
3. **Gia hạn +1 giờ** while sleeping creates an override to `min(now + 1h, 05:00)`. While already active it extends from current authoritative `override_until` by one hour, capped at 05:00.
4. Exactly T-15 before `override_until`, one boundary-keyed warning appears. Extend updates the shared authority; decline records/suppresses further fleet prompts for that boundary but does not shorten the already-authoritative deadline.
5. No response produces no implicit extension. At the deadline the override expires and relay returns to SLEEP automatically.
6. Existing immediate overtime cancellation remains available. At 05:00 overtime cannot continue; the inherited 05:00–05:45 early-start model remains separate.
7. Existing shared schedule CAS/propagation remains authoritative; no one-second provider polling/read/write loop may be added.

### Support-log operator workflow
- Exact authenticated Agent login `admin` or `tamnv2` may open **Cài đặt** and choose **Yêu cầu toàn bộ log hệ thống Báo hàng & xác nhận đơn**.
- A Yes/No confirmation precedes any mutation. Backend/server identity validation is mandatory.
- Yes issues one request-id/TTL control signal through a Google/Firebase-capable path suitable for Office Agent connectivity. Active authenticated Web/Android/Agent sessions respond once; logged-out sessions ignore it.
- Responders send unsynced local evidence plus one current snapshot, use dedupe and bounded jitter, and never re-upload already Drive-synced history merely because of the global request.

### D161 business shift semantics
- Human/business shift: **06:00–22:00**.
- Replay technical guard: **05:45–22:15**.
- The Replay guard provides operational margin and is not the shift definition.
- Overtime control begins when Replay enters SLEEP at 22:15, while outward business copy still describes the normal work shift as ending at 22:00.

### D161 bulk Picker revoke workflow

Status: Implemented in merged D161 Tranche C; Owner field acceptance pending.

1. Exact Agent login `admin`/`tamnv2` sees **Kích toàn bộ user** in the active-Picker card header.
2. Agent obtains/display the current authoritative target count for authenticated Picker/PDA sessions.
3. User accepts a destructive warning or cancels.
4. On Continue, user enters the current Agent password; failed/cancelled verification makes no provider/business mutation.
5. Agent submits one idempotent bulk-revoke command. The server invalidates the targeted Android session generations and closes affected realtime/notification state.
6. Optional Firebase/FCM signaling only accelerates the PDA presentation change.
7. The Agent shows a bounded result summary; individual Picker row-kick remains available.

The active Picker search/filter does not change the bulk target set.

### D161 manual-only Agent update workflow
- Agent startup never performs release-channel update checks.
- No 30-minute update timer remains.
- **Kiểm tra cập nhật** is an explicit operator action.
- Current version → concise current-status result.
- New version → one Yes/No install confirmation → Yes runs trusted download/checksum/replace/restart; No changes nothing.
- Check failure does not stop relay processing or invalidate the Agent session.

### D161 Android update workflows
**Unauthenticated/login screen**
- One bounded automatic version discovery may run without disabling login.
- New trusted version → **Cập nhật / Để sau**.
- **Cập nhật** downloads/verifies/installs; **Để sau** returns to login.
- A persistent **Kiểm tra cập nhật** control is always available for manual checking.
- Automatic/manual checks are single-flight and share the same trusted channel.

**Authenticated app**
- Tap visible version → **Tìm kiếm bản cập nhật?** Yes/No.
- No → no request.
- Yes → one check; current version reports current; a newer trusted version automatically proceeds to download/verify/install from that explicit consent.


## D161 Owner field-repair workflows — 2026-10-04

**Agent active Picker list**
1. Agent authentication succeeds.
2. Agent starts/reuses one gRPC observation stream immediately, without waiting for Web Confirm readiness; the stream watches the existing `agent_sync` document plus authoritative `picker_presence_projection/current`.
3. Active Picker sessions render regardless of business-window state.
4. WMS not-ready or outside-shift states may block PickList processing but do not blank the Picker list.
5. Agent logout stops observation and clears the list.

**HR blocked source**
1. Drive watch wakes the Worker and the Worker rereads the authoritative Sheet.
2. Any invalid row makes the complete snapshot HARD_BLOCK with zero user mutation.
3. Web shows bounded row numbers/reasons and a manual **Kiểm tra lại nguồn** action.
4. After the Sheet is corrected, recheck recomputes the authoritative snapshot.
5. Confirmation-required snapshots use explicit Yes/No; No preserves current users and keeps the proposal pending.

## D165 workflow additions

Status: implementation complete on the D165 Beta change set; automated technical validation PASS. Field/usage acceptance remains Owner-gated.

### Reporter PER_PICKER overdue workflow
- Applies only when auto-skip mode is `PER_PICKER`.
- Timed-out Picker tickets appear under **Quá hạn** while later/not-yet-timed-out tickets for the same SKU remain under **Đang xử lý**.
- A timed-out Picker may already have received system Skip eligibility, but the SKU batch remains pending for Invent until explicit resolution.
- **Đã có hàng** resolves the SKU across both waiting and overdue Picker groups and sends corrected results where needed.
- **Cho phép Skip** sends a new result only to still-waiting Picker tickets; already-overdue Picker tickets do not receive duplicate Skip.

### HAS_STOCK correction workflow
Only a current HAS_STOCK result exposes:
- **Sửa - Đang xử lý**
- **Sửa - Cho phép Skip**

Both require two confirmations and create a new auditable transition. Reopened processing resets auto-skip deadlines from the correction time.

### SLA-setting workflow
Saving processing-time / auto-skip settings requires a critical warning and current-account password re-authentication before commit.

`FIRST_REPORT` semantics are unchanged by D165.


## D165 Owner repair — Android Reporter parity

For a server-authorized REPORTER/ADMIN Android workspace:
- Under `PER_PICKER` with auto-skip enabled, show the pinned **Quá hạn** tab and authoritative count in addition to the four existing state tabs. FIRST_REPORT uses the unchanged four-tab workflow.
- A PENDING SKU may be in Đang xử lý (waiting Pickers) and Quá hạn (timed-out Pickers) simultaneously. Opening Quá hạn performs one bounded first list read; existing realtime event/scope updates rows and badges without polling.
- The Quá hạn **Đã có hàng** and **Cho phép skip** actions are server-authoritative. The latter never re-notifies tickets already auto-skipped; the former delivers corrected HAS_STOCK to affected users while keeping earlier timeout history.
- HAS_STOCK result rows allow explicit correction to PENDING or SKIP_ALLOWED, each with two confirmations and expected-version concurrency checking. Server emits an auditable new result and an explicit corrected-result Picker acknowledgement. Existing SKIP_ALLOWED-to-HAS_STOCK correction is preserved.
- Android-only source changes are D165 corrective work, not a new change ID. Beta owner/field PASS remains pending.

## D165 Owner refinement — Android Reporter tab set (supersedes earlier five/four-tab presentation)

Android Reporter uses **Đang xử lý**, conditional **Quá hạn** (`PER_PICKER` auto-skip enabled only), **Đã có hàng**, and **Cho phép Skip**. The prior **Picker đã thu hồi** visible tab is retired from Android only; withdrawn tickets remain in server audit/report history and the existing API data contract. Numeric tab counters appear **only** on Đang xử lý and Quá hạn. FIRST_REPORT transaction and deadline semantics are unchanged; the presentation shows three tabs when Quá hạn is inapplicable. No new polling, listener or provider work is permitted.

## D165 field repair — overdue is always a navigable UI tab, policy still authoritative

Supersedes only the D165 three-tab display under FIRST_REPORT or auto-skip disabled: Web and Android Reporter always expose four navigation tabs, with Quá hạn always present. When `auto_skip_enabled=false` or `auto_skip_mode != PER_PICKER`, Quá hạn shows count zero and an explanatory empty state; it does not create a new business workflow, query new overdue items in the Android background, or change FIRST_REPORT processing. When enabled PER_PICKER, existing exact overdue tickets, versioned result transitions, ACK and audit remain unchanged.

Reporter Android requests `/api/reporter/counters` with ISO `from`/`to` for the current Vietnam calendar day derived from the authoritative `server_now_ms` already returned by the Reporter recent snapshot. Missing-bounds HTTP 400 must no longer abort the entire Reporter initial refresh. Existing Web range handling and existing realtime scopes remain unchanged. Login, reconnect and ordinary result resolution are regression-critical.

### D165 Skip correction — unified resolved-result workflow (2026-10-07)

After a SKU is marked Skip, and only while Web SLA **Cho phép sửa kết quả** is enabled and the configured window from the *first SKU report* has not elapsed, Reporter/Admin can select **Sửa - Đang xử lý** or **Sửa - Đã có hàng** from the Skip result tab on Web or Android. Both require explicit confirmation (two steps), server-side previous-state+expected-version+deadline fencing and immutable audit; stale updates fail with an actionable error. Transition to pending reopens nonwithdrawn tickets and restarts applicable timeout countdown from correction; transition to HAS_STOCK resolves them as stocked. The inverse prior HAS_STOCK → PENDING/SKIP workflow stays intact.

Each correction creates one result event/ACK for the Picker users of this batch only, using the existing realtime+FCM pipeline. Notification texts include `SKU`, product, **Skip → Đang xử lý** or **Skip → Đã có hàng**, the responsible Inventory user and that this was a result correction; no unassociated Picker should receive it. Web and Android Picker surfaces present the same meaning, without extra polling.


## D166 — Future workflow proposals, no runtime authorization (09/10/2026)

- Result correction: research a single SLA-configured 15-minute-example correction window for both **Đã có hàng** and **Cho phép Skip**; hide expired **Sửa** controls on Web and Android, validate eligibility server-side, preserve version-fenced audit, targeted Picker corrected results and ACK.
- Web operations: research five tabs **Đang xử lý / Quá hạn / Đã có hàng / Cho phép Skip / Picker đã thu hồi** replacing current recent-results surface. Do not change Android withdrawn-tab policy.
- Agent daily SKU: research after-startup-ready, separate Supra browser UI → SKU file export → existing Inventory import → confirmed DONE; cover multi-Agent coordination, interrupted runs, wrong/stale files, login/session limits, noninterference with PRIMARY/ACK. **D126 manual SKU only remains runtime authority until Owner explicitly changes it**; no browser automation now.
- Reporting: research as-of-report-date storage area (LTA/Shelving examples), shortage frequency by SKU/area, and a revised overview/detailed reports package. **D002 forbids current bin/location master management**, so no source/schema enrichment without a separate approved scope decision.

These four are documentation-only Owner backlog additions under D166. Implementation, API/schema/provider access, and release are not authorized. Details: `docs/D166_APPROVED_BACKLOG.md`.


## D166-NEW-PICKER-REPORTING-DEFAULT-ON — Future Picker creation workflow (backlog only, 09/10/2026)

Owner wants a **newly created Picker account** to have **Báo hàng enabled automatically** after successful account creation. Evaluate each Inventory account provisioning route (HR Sheet validated synchronization/batch-apply and any explicitly supported Admin creation path) and its failed/duplicate/retry semantics. Do not treat a preexisting Picker whose HR metadata changed as a new Picker, do not reenable explicitly disabled existing accounts and do not reverse the D156 one-time default-OFF migration. Current D156 default-OFF remains the deployed rule **until explicit future Owner implementation approval**. Preserve existing capability check, role inheritance, Picker notices and quota/realtime behavior. See D166 backlog and Auth RBAC future proposal.


### D166 — shared result correction policy (candidate; supersedes D165 first-report edit-window wording)

A valid batch outcome `HAS_STOCK` or `SKIP_ALLOWED` has the same correction permission and stored deadline derived from **the time the outcome was first published** plus the existing configured correction minutes. These are distinct from SLA warning, escalation, and auto-skip timers counted from initial/PICKER report. Corrections may target PENDING or the opposite resolved status; each must retain role+expected version, immutable audit, targeted Picker result event and ACK. An edit inside an already-open window does not reset or extend it. The server rejects expired/disabled/no-deadline edits even if the Web or PDA UI is stale. Android/Web countdown is local-only and has no provider read/write cadence. In PER_PICKER, a ticket-level timeout while the batch remains PENDING is NOT the first published final batch result.

## D167 proposed (not deployed) — Reporter-selected meal breaks and unresolved overdue closure

Design request pending Owner code approval: at 10:55/17:55 VN Reporter on Web/Android receives an actionable cross-device mandatory selection of one 30-minute meal slot (11:00–11:30/11:30–12:00 or 18:00–18:30/18:30–19:00). Service records first valid confirmation per day/meal using CAS and sends scope event to dismiss other prompts; a late reconnect reads pending or confirmed state. **Only automatic Skip** pauses during the selected interval, including FIRST_REPORT vs PER_PICKER deadlines. Manual confirm HAS_STOCK/SKIP_ALLOWED/corrections and Picker shortage submissions remain enabled.

A PER_PICKER SKU first becoming overdue can remain PENDING despite an individual Picker already being allowed to skip. Use the first overdue timestamp of the batch episode for a serious +30-minute reminder and second +60-minute reminder; later Picker ticket does not reset this origin. For a day-N overdue PENDING batch still lacking a final human resolution, proposed system close at 03:00 VN N+1 sets batch SKIP_ALLOWED under separate SYSTEM_DAY_END result/audit identity, preserving first_report_at attribution to day N and actual resolution timestamp N+1. Prior Picker auto-skip result/ACK must not be duplicated; any remaining waiting tickets need explicit day-close behavior. Do not treat this proposed behavior as live policy.

## 2026-10-11 — D167 status reconciliation (supersedes proposal-only release wording above)

PR #550, merge `9bcff631fed9c3bde6f164b223da94968e0e700a`, technically deployed Beta meal-prompt and +30/+60/03:00 workflows. The preceding D167 design/proposal section is retained as historical origin, **not** the current implementation/release status. The full-hour missing-Reporter-choice auto-skip hold is already encoded in `service/src/meal-break-core.ts` but remains an unconfirmed Owner business exception. New-day batch creation conflicts at source level with the unique pending-SKU index and per-Picker OPEN uniqueness until separately reconciled; do not infer successful cross-midnight field handling from CI. Real-day shift, race, result ACK and business Owner acceptance remain pending. See `docs/D167_SYSTEM_REVIEW_2026-10-11.md`.

## 2026-10-11 — D167 D01–D07 Owner-locked business flows

**Employee enrollment:** Picker accounts are managed via authenticated Admin/Root Web form or the validated .xlsx template upload. Both paths share strict preview/reconcile/commit. Mandatory employee code, name and contractor; identical existing Picker records are skipped unchanged; mismatched name/vendor require review; conflicting privileged/non-Picker codes are blocked; omitted rows never disable users. Existing Picker shortage-reporting toggle stays unchanged, new Picker defaults on. Existing HR Sheets event-trigger source becomes legacy pending safe Beta migration, not a parallel account writer.

**Meal defaults:** Reporter first writer may select an early or late 30-minute window through Web/Android. No chosen slot ⇒ late 11:30–12:00 / 18:30–19:00 VN by system; old full-hour safety hold is superseded. Pause only AUTO-SKIP; no unauthorized manual-result pause.

**Day-N cleanup and next-day reports:** All day-N still-PENDING batches, including not-yet-overdue Picker tickets, are automatically resolved `SKIP_ALLOWED` at 03:00 N+1 (VN) with `SYSTEM_DAY_END` result provenance, distinct UI and Picker notification/ACK. SKU batch uniqueness and Picker duplication are scoped to exact VN business day so same SKU and same Picker can report on N+1 while N remains open; one active batch per SKU/day and one open ticket per Picker/SKU/day, no cross-day mixing. Human outcomes and withdrawals never get overwritten.

**PRIMARY daily SKU:** after 05:00 VN, only ready current PRIMARY within its managed WMS browser may perform one authorized read-only file export and service import per day. Daily ledger and fingerprint fencing avoid duplicate work after DONE; failover may only safely resume incomplete work. Auto-add new SKU, one Agent approval for renamed names, never delete source-absent SKU. Coarse LTA/Shelving time-ranged metadata is append/reconcile from verified observations; older than first evidence = UNKNOWN; no bin/quantity business mode.

The latest Owner selections replace prior `D167 proposed` wording above. They are **design authority only until separately commanded CODE READY and deployment**. See `docs/D167_OWNER_DECISIONS_D01_D10_2026-10-11.md`.

## 2026-10-11 21:33 VN — D167 Agent / Web SKU working modes, Owner supersession

PRIMARY Agent has three authorized future read-only managed-browser SKU jobs per VN date, not one: `INITIAL_05` after 05:00 ready is the day's full SKU active-list replacement (hide missing, not delete), then `DELTA_12` at one randomized 12:00–12:15 target and `DELTA_19` at one randomized 19:00–19:15 target perform sparse actual name/coarse-area changes without hiding absent SKUs. Server owns per-slot HA-generation fenced claim/one verified DONE and stable randomized schedule, no new frequent polling. Initial valid full source wins over previous day's name/area without per-SKU confirmation, while Web manual same-day changed field must not be silently overwritten by a later Agent source; require versioned preview/privileged conflict approval. Web manual imports default PATCH with separate guarded FULL REPLACE. Same normalized WMS SKU/name/area causes zero SKU-row/history write. Failure/defer does not mark DONE. Existing Confirm Picklist remains priority. See `docs/D167_OWNER_DECISIONS_D01_D10_2026-10-11.md`. Design only, executable and Beta release separately Owner-gated.


## D167 — Web-only protected edit of confirmed team meal slot (Owner 2026-10-12)

The first authenticated Reporter sets early/late period using the existing Web/Android flow. A subsequent **Web only** correction is allowed to the same Reporter or an Admin/Root only before 11:00 for lunch / 18:00 for dinner (VN). Masked credential input reauthenticates current signed-in identity on the Worker. Core rejects incorrect/expired proof, another Reporter, wrong date, unchanged or invalid choice, stale CAS and late edit. A successful change audits who/what/when, recalculates not-yet-resolved auto-Skip deadlines and informs all Reporters through the existing meal-break event. No APK or Agent feature update needed.


## 2026-10-12 — D167 continuous correction of an incorrectly selected EARLY meal slot

Supersede universal before-11:00/18:00 cutoff in the previous D167 meal-edit paragraph for an already confirmed EARLY slot only. On Web, any time after confirmation and strictly before 12:00 VN for lunch EARLY (11:00–11:30), or before 19:00 VN for dinner EARLY (18:00–18:30), an authorized original Reporter / ADMIN / ROOT can reauthenticate and change to LATE. 11:15, 11:35, 18:15, 18:35 are merely sample timestamps, not special minutes. Once choice is LATE, retain its original pre-11:00/pre-18:00 restriction. Preserve server clock, valid proof, VN date, CAS, original confirming Reporter, audit, pending-only deadline recalculation, alarms and realtime. Already completed Skip and other final outcomes remain immutable. No Android/Agent/WMS/Stable release authorized.



## D167 Owner 2026-10-12 — Verified roster prerequisite, all operator surfaces

A new Picker shortage transaction on day N is accepted only if the authoritative InventoryCore ledger contains a validated FULL publication for the **same Asia/Ho_Chi_Minh day N**, from authorized Agent or explicit Web FULL REPLACE. There is no 05:00 grace to report using day N-1 data, and manual Web PATCH cannot mark N ready. Before readiness, Picker/Reporter Web/Android receive a visible warning: “Danh sách SKU chưa được cập nhật cho ngày hôm nay. Vui lòng liên hệ Chuyên viên Pick Pack / Invent để cập nhật trước khi vào ca.” Picker new-report controls remain disabled; Service independently returns 409 `SKU_TODAY_SYNC_PENDING` to old clients. Older tickets/Reporter resolutions/ACK/withdrawals, live tabs/history and independent Picklist confirmation are **not blocked**. Upon FULL DONE, realtime and silent FCM initiate client recheck, including unchanged roster. No offline fallback.


## D167 2026-10-12 — Editing confirmed meal period via Web

Once a Reporter selects a meal slot for the day, only that same Reporter, or an ADMIN/ROOT, may replace it **on Web only** after verifying CURRENT account credential (privileged actor: OTP/emergency proof). Until 11:00 VN for lunch or 18:00 VN for dinner, Web displays form “Đổi giờ nghỉ” plus masked password and posts `/api/reporter/meal-break/edit` with current confirmed timestamp as CAS. Do not forward proof into InventoryCore, audit log, realtime or telemetry. In Core, one transaction checks day/role/old timestamp and updates one row, recomputes unexpired pending-auto-Skip mốc, audits before/after and re-arms deadline; old auto-Skip decisions/Picker ACK do not change. Existing Web/Android `meal_break` realtime scopes reuse old contract with no APK or Agent change. Android continues to show original preselection dialog, and its reconciliation dismisses stale one-winner overlays. Once 11:00/18:00 has passed, edit is rejected by Core even with valid password.


## D167 Owner 2026-10-13 — Web early meal and historical operations

For each VN calendar day before 11:00/18:00, authenticated Web Reporter/Admin/Root may first-select the 30-minute lunch/dinner slot without additional password proof; the first durable winner is authoritative. Android retains its existing 10:55/17:55 reminder window, and late/no-choice system fallback remains 11:30–12:00/18:30–19:00. Further Web-only corrections use the D167 current-account proof, CAS and existing cutoff constraints. Auto-Skip alone pauses; no change to human actions or already committed results. Store first choices/defaults/edits and accepted Agent-origin schedule changes in existing append-only audit with bounded read-on-demand 7/30/60 day view; absence of historic event is `Không ghi nhận`, not false on-time proof. Unified People screen retains Web/Excel validation, collision preview, safe Picker updates and per-role account management; no automatic mass deactivation.

## D168-E041 — Android sao chép SKU cho Picker và Reporter (Owner approved)

Tất cả màn hình đang hiển thị mã SKU hợp lệ cho Picker (lịch sử, popup kết quả) và Reporter (Đang xử lý, Quá hạn, Đã có hàng, Cho phép skip) hỗ trợ **ấn giữ SKU / dòng hiển thị** để sao chép nguyên SKU vào Clipboard của thiết bị. Không sao chép tên hàng/trạng thái hay dữ liệu user khác; việc bấm thường chọn dòng/xem Picker và bấm các nút xác nhận giữ hành vi hiện hữu. Danh sách tái sử dụng View phải gán listener lại theo chính bản ghi, tránh copy nhầm SKU; không thêm service call hoặc background listener. Phiên bản Android ký mới phát hành theo vc108 sau CI. Nguồn ứng viên 3e6f23773b6e830916e36a176397c3598e9fabd8.

## D168-E043 — Android Reporter xác nhận giờ nghỉ (vc109)

Popup Reporter/Admin phải có lời nhắc và **hai lựa chọn hiển thị đồng thời** (RadioGroup) cho đúng period Worker `LUNCH` hoặc `DINNER`. LUNCH: `11:00–11:30` = EARLY, `11:30–12:00` = LATE. DINNER: `18:00–18:30` = EARLY, `18:30–19:00` = LATE. Ban đầu không lựa chọn (không tự chọn EARLY); chỉ cho submit sau khi chọn; báo lỗi và bật lại nút khi thất bại. Không dùng AlertDialog message cùng single-choice list do một số PDA Android 11 ẩn danh sách. Dữ liệu, role, thời điểm 10:55/17:55, server CAS first-writer, Web edit và fallback LATE không thay đổi. Không thêm quota/service calls.

## D173-E551 — HY1 PickList / 2026-12-29

Owner confirms WMS integration permission. This is a scoped Agent198 exception to D126 for the authenticated Windows Agent VPS account. Website remains the default. Owner authorizes protected merge and Agent198 Beta OTA only via workflow_dispatch with exact main SHA. No provider changes, automated live order tests, Stable promotion or wider credential use.

- Only VPS may select API on the Confirm toolbar. Parse pasted cURL as data, never execute or persist it. Require HY1 and a successful read against the registered host. Re-enter on failure or logout. Do not forward session data to logs, cloud or another process.
- Preserve Website and SKU behavior. Use a single API lane, resolve exact PL from complete data, return choices for ambiguous suffixes. No batch POST. Check PRIMARY and generation immediately before each confirmation. A success requires a positive WMS business response.
- Repeat successes use a two-minute full-code cache from v45. Fourth confirmed miss or fourth repeated rejected input in 60 seconds uses existing 5/30/60 minute lock escalation. Technical failures and ambiguity do not count. Pre-submit API failure allows ready Website standby to take over. Unknown POST results must never be treated as safe retries.
- Retain CI, Host14 and SHA-256 release readback with v197 rollback. Owner defers field testing until after OTA. Then verify current authorized HY1 contract, Windows UI, expiry, replay protection across process loss, failover including ACK loss, and load within existing deadlines. No FIELD or OWNER PASS inferred.

## D173-E551 — Agent199 / 2026-12-30

Agent199 repairs v198 HY1 field failure. Accept curl --url and positional HTTPS. Validate one record, distinguish HTTP, timeout and payload errors. Owner authorizes Agent-only Beta OTA. Live retest pending. No new endpoint, no session persistence. Retain VPS and HY1 checks, single exact confirmation, Host14 and v198 rollback. Do not infer the cause of a masked server error without field evidence.

## D173-E551 — Agent200 / 2026-12-30

Agent200 fixes v199 FIELD FAIL. Owner approves the registered read-only HY1 warehouse zones GET to validate VPS sessions independently of pending Picklists and Agent-only Beta OTA after CI. This supersedes list-based login. A successful WMS status is required. No order or zone rows required. Check Picklist data only for actual work. Empty or malformed lists cannot authorize a POST or increment Picker lock counts. Keep Host14 and rollback to v199. FIELD and Owner acceptance pending.


### D173-E551 — Agent v201 HY1 cache (2026-12-30)
Owner reports v200 FIELD FAIL for Picklist lookup and approves Agent-only code and Beta OTA after required gates. Preserve independent zones GET sign-in, VPS-only opt-in and Web HA. Use the Website-equivalent HY1/WIN date range (VN today minus 7 days through today), 100 rows/page, complete paginated snapshot in session RAM for 30 seconds; preload best effort after valid sign-in, refresh once on miss, and never use partial or expired data to choose a full code. Match suffixes exactly; prompt with candidates on ambiguity. Confirm a single exact PL behind the current PRIMARY and freshness fences. Positive business response only; uncertain mutation is never retried. Reuse recent full-code success for two minutes. Lock on three distinct re-submissions of a successful code within 60s, on the third identical submission after two explicit rejections, or three consecutive verified misses in 60s; retain shared 5/30/60 minute escalation, no strike for technical errors or ambiguity. No polling, credential persistence, real WMS testing, new endpoints, Stable, D172 or other channel change. FIELD and OWNER acceptance pending.


### D173-E551 — Agent v202 HY1 session recovery (2026-12-30)
Owner confirms v201 incorrectly reports expired API session during actual work and approves code, offline/integrated CI and Agent-only Beta OTA v202. Preserve v201 lookup, exact single-code POST, dedup and spam guards. Only an explicit HTTP 401 followed by an independent HTTP 401 from the registered HY1 zones GET proves session expiry. Temporary connection, TLS, timeout, 429, 403, server or response faults retain credentials in local RAM and do not switch the mode or count against Picker. At most one bounded retry of a transient GET per work, with existing request freshness and server Retry-After cooldown; no uncertain POST retry. On verified expiry close any uncertain request before role transfer, check local Website first, report SESSION_EXPIRED via existing authorized PRIMARY incident email, then switch the VPS to Website; use existing HA only if local Website is not ready. No credential capture/forwarding, new WMS or mail endpoint, production Worker change, Host14, PDA, Web, Stable or D172 release. No direct live WMS checks or actual email test; FIELD and OWNER pending.


### D173-E551 — Agent v203 HY1 operator and VPS auth recovery (2026-12-30)
Owner reports stale API PRIMARY UI while sole PRIMARY, and no observed replacement email after consuming VPS exit OTP. Owner approves Agent v203 and scoped existing Beta Worker OTP release after required checks. Exact authenticated ADMIN/ADMIN or PICKPACK_ADMIN/PICKPACK_ADMIN Agent logins admin, tamnv2 and vps may locally opt into HY1 API or Website. Reuse existing PRIMARY generation fencing, serial queue, HY1-only endpoints, RAM-only explicit WMS session and local Website-first failover. Role display uses actual local coordinator and refreshes on existing Agent header and role event, with no polling or automatic promotion. Worker OTP consumption+rotation remains one-use; VPS rotation may retry one temporary delivery error using the same stored challenge, reports next-code receipt status to Agent, and avoids stale cancellation via correlation ID. Owner rejects predictable time-only emergency for VPS in favor of optional secret-backed time code: standard six-digit 30-second TOTP, one-step clock tolerance, server-side one-use atomic replay protection and five-failure five-minute lock. Exact active VPS with matching Agent roles only, only Agent login/local reauth; Web, Android, remote control and other accounts retain their current policies. Dedicated optional existing Beta Worker secret VPS_TOTP_SECRET (32 Base32 chars, 160-bit random seed), no value in repo, logs, Agent or API response; Owner must enroll through trusted authenticator and direct Worker secret provisioning once, absent/invalid seed disables TOTP. No new public endpoint, no new Worker/DO/schema, no WMS request, no real OTP mail or credential test from CI. No Stable, D172, Web logic, APK, Gateway, Host14, unrelated Worker or infrastructure mutation. Field and Owner acceptance pending.
