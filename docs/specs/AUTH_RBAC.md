## D173-E146 — Picker shift cutoff service (07/11/2026)
The existing E123 authoritative per-login shift deadlines remain unchanged. At the 14:00/22:00 VN Cron boundaries, only expired active Android PICKER session generations are revoked; new session generation plus start-time CAS prevents killing a later valid login. Reuse the existing `picker_session_controls/{firebaseUid}` generation listener, with durable per-cutoff retry; no new APK, roles, collection, Rules grant, actor token or browser/offline authority. Web/Agent/Reporter/OBPP accounts are excluded. SQL authority is effective even if Firebase delivery is delayed. Owner approved gated code/release; field and business acceptance remain unverified. See `docs/D173_E146_AGENT169_SKU_HELPERS_PICKER_SHIFT_2026-11-07.md`.

## D173-E123 — VPS deferral authorization (Owner 03/11/2026)

Narrow existing Firestore Rules update: owner-only `vps_reclaim` CAS update may set `DEFERRED` as well as `APPROVED`, preserving all current actor, expiry, generation and immutable-field rules. `DEFERRED` never grants the VPS PRIMARY role. The underlying existing Firestore document and rules deployment require independent D172 regression. No permission expansion for untrusted Picker/Reporter.

## D173-E123 — Picker session cutoff (Owner 03/11/2026)

Only authenticated Android Picker sessions are subject to automatic cutoffs: login before 10:00 VN -> 14:00 VN; login 10:00–21:59:59 -> 22:00 VN; new login >=22:00 receives next 22:00 cutoff, not a prior elapsed cutoff. InventoryCore server-UTC started_at is authoritative, Worker and InventoryCore reject expired generation. Reporter/Admin/Web/Agent/OBPP unaffected. Re-login after cutoff creates new generation; business operations still obey the independent operating-window/SKU/authorization gates. No offline business transaction or WMS double-commit. See D173 E123 scope.

## D173-E096 — Owner release approval for named Usage operators (28/10/2026)

Owner approves existing production Worker GET Usage route for exact vps/admin/tamnv2 and signed Agent158, subject to existing role/session validation, negative RBAC tests, Worker-first deployment and pinned native Agent CI. No new business privileges or broad ADMIN bypass. D172 HOLD and no Firebase Rule modification.

## D173-E096 — Giám sát Usage mở đúng ba danh tính đặc quyền (28/10/2026)

Existing read-only GET /api/agent/vps-usage: employee_code exact lower-case vps, admin hoặc tamnv2, chỉ với Firebase authenticated Agent session và base_role chính xác ADMIN/PICKPACK_ADMIN bằng role thực, không cấp mọi admin khác, không cho Picker/Reporter. Agent tab cũng kiểm tra exact account; Worker là boundary bắt buộc. Không có quyền mutation hay nguồn/provider token ở EXE. Chỉ SOURCE candidate; Worker deployment và FIELD chưa được cấp phép.

# AUTH_RBAC — Canonical authentication and role authority

Status: **CANONICAL PRODUCT SPEC**.

## Roles and inheritance

- `PICKER`: operational report creator; sees own reports.
- `REPORTER`: processes unresolved batches.
- `ADMIN`: inherits Reporter operations and administers Reporter accounts, Picker lifecycle, HR source, Master SKU, dashboard/reporting and permitted settings.
- `ROOT`: highest application role; inherits **all ADMIN + REPORTER capabilities** and additionally manages both ADMIN and REPORTER accounts plus all Picker lifecycle controls. ROOT is protected from normal subordinate management flows.

The service is authoritative. Client-provided role is never trusted.


## Root effective-role test mode

Only the immutable application identity whose base role is `ROOT` may switch its temporary effective role for acceptance testing.

- Allowed effective roles: `ROOT`, `ADMIN`, `REPORTER`, `PICKER`.
- The base role remains `ROOT`; it is not rewritten to a subordinate role.
- Normal API authorization, realtime projection/tickets and role-target FCM routing use the **effective role**. A downgrade is therefore a real permission downgrade, not a client-side visual simulation.
- Existing realtime sockets for ROOT are closed when the effective role changes so a connection created under a higher role cannot keep higher-role projection.
- The Root-only role-switch route authorizes against immutable `base_role=ROOT`, so ROOT can restore `ROOT` even while its effective role is lower.
- No ADMIN/REPORTER/PICKER account may access the role-switch route.
- Web shows the selector only when `base_role=ROOT`. Android reads the server-authoritative effective role on resume and rerenders the role surface when it changes.
- The selected effective role persists server-side across Web/Android sessions until ROOT changes it again.


## Provisioning hierarchy

- ROOT may create/manage `ADMIN` and `REPORTER`.
- ADMIN may create/manage `REPORTER`.
- PICKER is provisioned from configured HR Sheet data by Mã nhân viên through Preview → explicit Apply.
- Admin/Root may independently manage Picker lifecycle after import: single, multiple selection, or all Picker accounts can be opened, disabled, or deleted.
- Changing HR source does **not** automatically delete/disable Picker accounts absent from the new source.
- Existing disabled Picker remains disabled during later HR sync until Admin/Root explicitly reopens it.
- Historical ticket/event data remains independent from Picker account deletion.
- ROOT cannot be managed through normal account-management APIs.

## HR source mapping

Admin/Root configures:
- Google Sheet URL;
- exact tab name;
- exact/normalized source column name used as `Mã nhân viên`;
- exact/normalized source column name used as `Họ và tên`.

Product logic must not require the literal headers `MNV` or `Họ tên`.

## Login/session foundation

`username/Mã nhân viên + password → Worker verification → Firebase custom token/session exchange`.

Passwords/secrets are runtime-only. Repo contains no password value.

## Password policy in current Beta behavior

- New ADMIN/REPORTER account creation requires the authorized manager to set an explicit password.
- Managed password maintenance is **direct password change**, not “reset to default”.
- Manager-set password changes rotate session/Firebase identity authority and disable prior notification/session presence for the target.
- Newly provisioned PICKER accounts use the protected Picker default-password runtime secret defined by Owner; its plaintext value must never be committed/logged.
- Legacy PICKER accounts that already exist but have no password hash/salt lazily initialize from the same protected Picker default at first successful password attempt, so they do not remain permanently blocked by `PASSWORD_NOT_INITIALIZED`.
- The legacy fallback may use the protected Root bootstrap secret only when the dedicated Picker default binding is absent in Beta; no plaintext password is stored in source.
- Existing authenticated users may change their own password through the normal account flow.

## Stable hardening still open

Do not invent Stable Root MFA/recovery, final password KDF, rate limit or lockout policy. These remain explicit open decisions in `OWNER_DECISIONS.md`.
## Realtime cursor authorization

Realtime sequence numbers are global infrastructure metadata, not proof that a user is authorized to view every event occupying those numbers. Delta scanning may advance `cursor_seq` across rows excluded by RBAC while returning only the role/user-projected events authorized for the authenticated principal.

Picker clients must not infer, request or receive another Picker's event payload merely to make sequence numbers contiguous. Reporter/Admin/Root projections continue to follow their approved inherited capabilities. A resync never weakens normal RBAC; authoritative reconcile reads remain authenticated role-specific endpoints.


## D075 — Relay Agent RBAC

- Relay Agent is an ADMIN workstation identity, not a Picker identity.
- Agent pairing/login requires both effective role and immutable base role to equal `ADMIN`; ROOT effective-role simulation does not qualify.
- Firebase custom tokens include `app_role`, `app_base_role`, and `app_user_id` for relay Rules.
- Shared relay Rules allow PICKER to create/read/delete only requests where `picker_uid == auth.uid`.
- Shared queue collection read and ACK mutation require `auth.token.app_role == 'ADMIN'` and `auth.token.app_base_role == 'ADMIN'`.
- ADMIN ACK metadata must identify `agent_admin_user_id == auth.token.app_user_id`.
- Passwords and Firebase credentials remain local/session-only and are never written to RTDB, logs, GitHub or update metadata.

## D080 — WMS POC identity and secret boundary

- WMS capture/probe controls are available only after the Windows Agent has restored/authenticated its existing real `base_role=ADMIN` application identity.
- The SUPRA Inventory ADMIN identity and the company's WMS browser login are separate authorities. The Agent must never synthesize, hard-code, commit or log a company WMS credential/session.
- Interactive WMS login is performed by the authorized user only when the dedicated browser session requires it.
- Captured `Authorization`, `Token`, `APISID`, `SID`, `SCID`, `USID` and related request-session values live only in process memory and are excluded from diagnostic output.
- D080 grants no WMS mutation permission and does not change application RBAC.

## D081 — Agent/WMS credential separation

- SUPRA Inventory ADMIN login inside the Agent remains the application's own authentication path: masked password input → HTTPS project backend → verified Firebase ADMIN claims → refresh token protected with Windows DPAPI.
- The ADMIN plaintext password is never persisted or logged; the UI password field is cleared immediately after the Agent copies it for the current HTTPS request. As with any desktop client, a fully compromised Windows user/process can still observe process memory; this is not represented as an absolute guarantee.
- Company WMS credentials are **not** entered into or stored by the Agent. WMS login remains interactive on the official `wms-supra.winmart.vn` browser page.
- The dedicated WMS browser uses its own profile directory; browser-managed login/cookies remain under Chromium/Windows user storage behavior. Agent only captures the allowlisted Supra API request headers required by D080 into process RAM and redacts them from diagnostics.
- DevTools remains bound to loopback `127.0.0.1` on a random ephemeral port while capture is active.

## D082 — Picklist lookup authorization boundary

- The relay workstation still requires a real SUPRA Inventory `base_role=ADMIN`; no new role receives WMS access.
- The company WMS session remains a separate, user-authorized browser session. Raw WMS credentials/session/header/signature values remain secret runtime material and are never persisted into RTDB, repo, diagnostics, overlay settings or Android.
- A valid HY1 session already in Agent RAM disables the manual `Mở WMS + lấy phiên` action. This prevents repeated login/browser capture while a usable session exists.
- A PDA relay request is not authorization to open a company login surface. Missing/expired WMS session returns a bounded session-required status; browser login must be initiated locally by the workstation operator.
- D082 grants only read access to the registered Picklist-list GET. It grants no confirmation/mutation authority.

## D085 — Agent HA and anti-spam authority

- Multiple machines may authenticate as real base-role ADMIN Agents, but only the WMS-ready Agent holding the active lease may process Picklist jobs.
- PICKER may read the bounded active-leader availability record so the PDA can decide whether a processing Agent exists; PICKER cannot write leadership.
- Only real base-role ADMIN Agents may write leader lease/heartbeat, persistent Picker rate-limit state, SWITCHING state and ACK metadata.
- Rate-limit identity is bound to the authenticated Picker job identity. Lock state is not trusted from the PDA and cannot be cleared by changing PDA.
- Windows user-mode auto-start grants no application privilege. Agent application access still requires D075 real ADMIN authority.
- WMS/browser credentials remain separate from application RBAC and are not persisted by the Agent as raw session/header material.

## D086 — encrypted WMS session and protected Agent exit

- D086 overrides the earlier RAM-only persistence wording for the **captured WMS request-session snapshot only**. The Agent may store that snapshot locally as a Windows DPAPI `CurrentUser` encrypted file on the authorized workstation so startup can validate/reuse it without browser recapture.
- Company WMS username/password are still never entered into or stored by the Agent. The encrypted file contains only the already-authorized request-session material required by the approved read-only HY1 calls.
- The encrypted WMS session file is local-only and must never be copied to GitHub, RTDB, logs, support artifacts, overlay settings or Android.
- SUPRA Inventory application authority is unchanged: the Agent still requires a real immutable `base_role=ADMIN` + effective `ADMIN`.
- A graceful Agent shutdown requires the currently authenticated ADMIN's locally protected password verifier. The verifier is salted/derived and itself DPAPI-protected; plaintext password storage/logging is forbidden.
- Runtime watchdog/autostart changes process persistence only and grant no extra application/WMS privilege.

## D088 — persistent single interactive Web/Android session and independent Agent authority

- One application account has exactly one **interactive** session generation across Web and Android/PDA. A successful new Web or Android login increments the server-authoritative `session_generation`; every older Web/Android token for that account becomes invalid with `SESSION_REPLACED`.
- Web and Android persist the current refreshable application session locally so reopening the same browser/app does not require another login while that session remains current. Passwords are never persisted by this mechanism.
- Session validity is enforced on normal authenticated API calls and refresh, not by a high-frequency background polling loop. Existing realtime connections are requested to close when a new interactive session is activated; API generation checking remains authoritative.
- Existing pre-D088 tokens without the new session claims fail closed as `SESSION_UPGRADE_REQUIRED` and require one login after deployment.
- Password change increments the interactive session generation and invalidates older Web/Android sessions.
- The Windows Agent uses an explicit `AGENT` auth channel and is **not** subject to the one-interactive-session generation. This is required to preserve D085 multi-Agent HA. Agent login still requires immutable base role ADMIN and effective ADMIN.
- D088 closes open decision O002 for the current Beta product: Web + Android share one interactive session per account; real ADMIN Agents remain a separate multi-Agent operational channel.

## D094 — Agent saved-session replacement semantics

- Real-base ADMIN remains the only valid Windows Agent application identity.
- Agent persistence stores a Firebase refreshable session under DPAPI CurrentUser; it does not store the plaintext ADMIN password.
- Startup refresh/revalidation must still prove effective role `ADMIN`, immutable base role `ADMIN`, correct Firebase project audience and application user claim before the stored session is accepted.
- Logout removes the persisted Agent application session and stops relay leadership/listening for that identity.
- A later successful ADMIN login replaces the persisted identity/session with the new account.
- Agent session persistence remains independent from the single interactive Web/Android session generation and independent from the separate company WMS browser authority.


## D098 — Firebase credential authority and independent client session slots

D098 supersedes D088's single shared Web/Android session-generation model.

- Firebase Authentication is credential authority; InventoryCore remains business/RBAC authority.
- One logical user has one stable Firebase UID and may concurrently hold at most one session in each channel: `WEB`, `ANDROID`, `AGENT`.
- Same-channel second login returns `SESSION_ACTIVE_OTHER_DEVICE`; only an explicit force/continue action replaces that same channel. Every authenticated business API validates the channel generation so an old token cannot continue after replacement.
- Role/client matrix:
  - PICKER: ANDROID only.
  - REPORTER: ANDROID + WEB.
  - ROOT: ANDROID + WEB.
  - ADMIN: ANDROID + WEB + AGENT.
- AGENT requires immutable/base role ADMIN and effective ADMIN. ROOT effective-role simulation is not Agent authority.
- Web/App login may continue to accept MNV/username as product UX while Firebase verifies the resolved identity/password. Existing PBKDF2-SHA256 password material is migration input only; new credential verification authority is Firebase.
- Firebase UID is stable. Password change, disable or session replacement invalidates the proper channel/credential state without UID rotation.
- ROOT/ADMIN recovery email is stored as business identity metadata and synchronized to Firebase Auth. Password reset requests are enumeration-safe and send only when user + registered email match.
- PICKER Web access is server-denied even if a client is modified. REPORTER/ROOT Agent access is denied by Firestore Rules/claims and Agent-side claim checks.
- Agent refresh tokens may remain DPAPI CurrentUser protected locally; plaintext passwords/tokens must never be persisted or logged.


## D099 — Firebase Email/Password provider is a runtime prerequisite

- D098 Firebase credential authority is valid only when the Beta/Stable environment's Email/Password provider is explicitly enabled and password-required.
- Deployment acceptance must read provider config from Identity Toolkit. Beta main may repair the in-scope Beta config automatically; Stable remains OWNER-GATED.
- A synthetic ephemeral user must prove the exact PBKDF2-SHA256/100000 import contract can sign in before runtime auth is called PASS. The synthetic account is deleted in the same test.
- Web/App resolve username/MNV to the authoritative Firebase identity through Inventory Worker and may perform a one-time migration repair only when the same plaintext password verifies against the canonical InventoryCore PBKDF2 hash.
- Agent does not call Worker for login. Agent therefore accepts the registered ADMIN email + password directly against Firebase. This preserves Office-network independence and avoids an unauthenticated username→email directory.
- Passwords, password hashes, salts, ID tokens, refresh tokens and service-account material remain prohibited from logs/repo.


## D100 — shared-UID username authentication and destructive ROOT authority

- Web/App continue username/MNV login through the Worker resolution layer.
- Agent accepts ADMIN username/MNV + password. The Agent derives the same deterministic synthetic Firebase alias email as the service; users never type or need to know this alias.
- One logical user has exactly one Firebase UID across Web/App/Agent. The Firebase password identifier is deterministic from role + username/MNV; the registered real email is recovery/OTP metadata only. Firestore Agent authorization remains real base/effective ADMIN only.
- ADMIN password/status changes update the same Firebase identity used by Web/App/Agent. `firebase_agent_ready` is readiness metadata for direct username Agent login, not a second Firebase user.
- Only `base_role=ROOT` **and** current effective `role=ROOT` may use System Reset APIs.
- ROOT System Reset requires current ROOT password + emailed 6-digit OTP before execution.
- ROOT/ADMIN self-service password recovery uses a hashed, single-use project token sent to the registered real email; the token expires after 15 minutes and the resulting password update applies to the same Firebase UID.
- Reset must never delete/disable/rotate ROOT identity, ROOT password, ROOT recovery email or ROOT Firebase UID.

## D106 managed credential commit contract

For Web-managed ADMIN/REPORTER creation and password updates:

1. InventoryCore derives/stores the existing PBKDF2 material.
2. The service provisions or updates the same deterministic Firebase UID/alias.
3. While the submitted plaintext exists only in request memory, the service writes that password natively with Identity Toolkit.
4. The service performs a direct signInWithPassword against the deterministic Firebase alias and verifies localId equals the expected UID.
5. Only after step 4 may Firebase password readiness be marked; ADMIN Agent readiness is marked only after the same proof.
6. A create that fails after the InventoryCore row was inserted must compensate by removing the external UID first and then using the guarded internal create-rollback route. Rollback is refused after Firebase readiness is committed.
7. Secrets/passwords/tokens/hashes/salts are never emitted in logs or public responses.

This closes the partial-create state where the Web reported failure but an account remained in InventoryCore, and closes the readiness gap where Web password reset returned success while direct Agent Firebase password login still failed.

## D109 management audit visibility

- `Nhật ký → Lịch sử thao tác` remains an Admin/Root management surface under the existing Web navigation/RBAC.
- The stored management-audit projection includes actions performed by REPORTER, ADMIN and ROOT. Picker actions are deliberately excluded from this view.
- Recording an actor role/display name does not grant new permissions; authorization continues to use the existing effective/base-role rules.
- Audit output never returns credentials, passwords, tokens, cookies, signing material or other secret fields.

## D110 Android role restriction

D110 narrows the D098 Android client matrix without changing Web or Agent authority:

- PICKER: ANDROID only.
- REPORTER: ANDROID + WEB.
- ADMIN: WEB + AGENT; **ANDROID denied**.
- ROOT: WEB; **ANDROID denied**.
- Android denial is enforced server-side from immutable/base role, so ROOT role simulation cannot bypass it and a modified/stale App cannot obtain or refresh an Android ADMIN/ROOT business session.
- Existing same-channel session replacement rules, Firebase UID/credential authority, Web roles and real-base ADMIN Agent requirements remain unchanged.

## D116 — Picker-only bulk account selection

- Bulk enable/disable/delete selection is semantically limited to accounts whose role is PICKER.
- ROOT is never bulk-selectable or normally manageable. ADMIN/REPORTER rows are not represented by Picker bulk checkboxes and cannot become selected through **Chọn tất cả Picker**.
- In all-Picker mode, an operator may deselect/reselect individual Picker rows. The client sends the exception set and the server removes those IDs from the PICKER target set before mutation.
- Server authority remains role-based: even malformed/non-Picker IDs cannot widen the target beyond the existing role=PICKER server filter.
- Existing actor hierarchy remains unchanged: ROOT may manage ADMIN/REPORTER/PICKER where already authorized; ADMIN may manage REPORTER/PICKER; normal APIs cannot manage ROOT.

## D119 — Quản trị Invent / Quản trị Pick Pack and Android capability boundary

- Existing internal `ADMIN` is retained and its user-facing label becomes **Quản trị Invent**.
- New internal role `PICKPACK_ADMIN` is **Quản trị Pick Pack**.
- `PICKPACK_ADMIN` is additive and least-privilege: Picker personnel lifecycle, SKU catalog/import operations, read-only shortage/reporting/history/export and explicitly granted Picker-contact capability only.
- `PICKPACK_ADMIN` cannot resolve shortage results, correct Báo hàng outcomes, modify SLA/timeout/auto-skip policy, use system reset or manage ADMIN/ROOT authority.
- D119 supersedes D110 only for real-base `ADMIN`: ADMIN may hold an ANDROID session but Android business capability is restricted to Reporter-equivalent operations. ROOT and PICKPACK_ADMIN remain Android-denied.
- Windows Agent is an explicit channel exception: real-base `ADMIN` **or** real-base `PICKPACK_ADMIN` may authenticate as an Agent operator. Both may use the existing guarded PickList lookup/confirmation flow; both may use D119 Agent SKU synchronization/update. `PICKPACK_ADMIN` Agent permission does not authorize any Báo hàng resolve/correct/SLA mutation API.
- Picker-presence projections expose only bounded operational identity/status metadata; FCM tokens and credentials are not readable by Agent clients.

## D120 — ROOT-only managed account role mutation

- Only immutable/effective ROOT on Web management authority may change an existing managed account role.
- Allowed conversions are strictly among `ADMIN`, `PICKPACK_ADMIN`, and `REPORTER`.
- `PICKER` remains HR-source authoritative and cannot be converted manually through the account editor. `ROOT` cannot be assigned through this operation.
- Non-ROOT actors retain their prior D119 management scope; passing a different role in the request is rejected server-side.
- Successful role change clears any role override, increments server session generations, clears Web/Android device-session ownership, disables current FCM devices, removes presence, resets Agent Firebase-readiness where applicable, writes `USER_ROLE_CHANGE` audit metadata and synchronizes Firebase custom claims to the newly stored base role.
- Admin-class target roles continue to require the configured recovery/auth email policy.

## D125 — Office client RBAC boundary

- D125 removes all Agent-specific business authority that existed solely for Supra/WMS/PickList confirmation or WMS-derived SKU synchronization.
- The Office Windows client must not gain a business permission merely because it runs on the Office network or uses an AGENT authentication channel.
- Every Office business read/mutation must be constrained by the authenticated application identity and the same server-side role capability that authorizes the corresponding Inventory/Web operation.
- Wi-Fi/SSID detection is presentation/activation context only and is never authentication, authorization or trust proof.
- Firebase/Firestore rules may protect the Office bridge, but they do not replace InventoryCore/Worker RBAC for authoritative business transitions.
- No role, including ROOT/ADMIN/PICKPACK_ADMIN, is authorized by D125 to expose or use a Supra/WMS user session through project software.
- Stable remains OWNER-GATED.

## D126 — Browser UI authority boundary

D126 supersedes D125 before implementation.

- Agent business roles remain the currently approved Agent operator roles. Office/Wi-Fi state does not create new business authority.
- Supra authentication belongs only to the user-controlled managed browser. Project code must not extract, persist, replay or refresh browser/Supra authentication material.
- Browser DOM automation does not grant broader authority than the existing PickList confirmation workflow. Existing Agent identity, PRIMARY ownership, generation/freshness, confirmation guards and rate limits remain required before any PDA-triggered or manual mutation.
- Direct WMS/API authentication with captured Supra session material is forbidden.
- Browser DOM mutation is limited to the exact D126 Confirm PickList page and exact approved controls. Failure to establish page/control identity blocks the action.
- Stable remains OWNER-GATED.


## D143 RBAC refinements

- `PICKPACK_ADMIN` gains the existing **Ca vận hành** read/control capability only; this does not grant Reporter result resolution, SLA-policy mutation, system reset, ROOT/ADMIN authority management or any unrelated ADMIN capability.
- The base ROOT Web permission-review selector may choose effective `PICKPACK_ADMIN` in addition to ROOT/ADMIN/REPORTER/PICKER.
- Managed-user listing excludes ROOT from normal personnel/account presentation.
- Deletion of managed ADMIN/PICKPACK_ADMIN/REPORTER accounts is a real-ROOT-only operation. Server validation rejects ROOT, Picker, unknown, mixed-invalid or non-ROOT actor targets. Picker bulk enable/disable/delete remains a separate Picker-only operation.
- External Firebase identity cleanup after an authoritative managed-user deletion is best-effort. InventoryCore removal revokes application authority even if external identity cleanup must be retried later.

## D144 — Agent authoritative Picker-session revoke

The Beta Agent may request revocation of one Picker Android session only when authenticated as a real ADMIN or real PICKPACK_ADMIN Agent identity. The target is bound by application user id plus Firebase UID. Revocation advances the authoritative Android session generation, clears Android device/presence state, disables the prior Android notification registration and closes Android realtime. Immediately before disabling the prior Android FCM target, Worker may send one best-effort backward-compatible re-login alert; that alert is presentation compatibility only and is never session authority. Effective-role impersonation is not sufficient. Stable remains OWNER-GATED.
## D146 — Managed-account delete hard boundary

Managed ADMIN/PICKPACK_ADMIN/REPORTER deletion is a ROOT-only destructive action and must be gated on **both** identity levels:

- `base_role == ROOT`; and
- current/effective `role == ROOT`.

The rule is enforced independently in Web presentation/selection, Worker API and InventoryCore mutation handling. Therefore:

- a real `PICKPACK_ADMIN` cannot select or delete an `ADMIN`;
- a ROOT user temporarily reviewing the system with effective role `PICKPACK_ADMIN` cannot select or delete an `ADMIN` or any other managed account;
- changing client HTML/API input cannot bypass the InventoryCore guard;
- true ROOT operating as ROOT retains the existing managed-account deletion authority.

Picker bulk actions remain governed by their separate Picker-specific RBAC and are not widened by this rule.

## D155 Picker contractor and Báo hàng capability authority

- contractor_name and shortage_reporting_enabled are Picker-only account attributes; they do not create a new role.
- shortage_reporting_enabled is independent from users.status. ACTIVE + reporting disabled remains a valid signed-in Picker for non-shortage capabilities.
- ADMIN, PICKPACK_ADMIN and ROOT may execute only the D155 Picker reporting enable/disable bulk actions. D155 does not grant PICKPACK_ADMIN existing ADMIN/ROOT Picker lifecycle disable/delete authority.
- Worker/InventoryCore checks server-side capability before shortage create/withdraw and before targeting new Picker shortage result delivery. Client UI state is not authority.
- Báo hàng capability propagation is Cloudflare Worker/InventoryCore/WebSocket only. Firestore/RTDB documents, claims or listeners must not be used as capability authority or synchronization.
- Contractor is display/search metadata only and is not authentication, authorization or routing authority.

## D156 reporting-default migration boundary

D156 changes no role authority. It changes only the default state of the existing Picker shortage-reporting capability.

- Existing and newly provisioned base PICKER accounts default to shortage_reporting_enabled = false.
- Missing/null capability state is interpreted as disabled for PICKER.
- ADMIN, PICKPACK_ADMIN and ROOT retain the D155 enable/disable authority; REPORTER and PICKER cannot change it.
- A later explicit enable survives HR identity sync.
- users.status remains independent; reporting disabled does not revoke login, Xác nhận đơn/PickList or Agent contact capability.
- Schedule recovery never changes identity/RBAC and cannot authorize a request outside the Agent-owned effective schedule.


## D159 isolated Usage-test authentication boundary

- The standalone D159 Windows utility has **no login UI**.
- It may read only the already-existing Agent DPAPI `CurrentUser` saved session and use its refresh token in process memory to obtain a short-lived Firebase ID token.
- D159 must not call password sign-in, persist a new refresh token, modify/delete `session.bin`, create a parallel credential store or weaken Agent v94 authentication.
- The separate D159 Apps Script validates the Firebase ID token using the existing Beta Firebase identity contract and accepts only identities where effective `app_role` equals `app_base_role` and is exactly `ADMIN` or `PICKPACK_ADMIN`.
- A publicly reachable Apps Script URL is not authorization. Missing/expired/invalid token or role mismatch fails closed.
- Firebase Web API key value remains runtime configuration only; it is never committed or logged.
- D159 grants no business mutation capability and no access to WMS/session/cookie/header/signature material.

## D159 v3 — Usage visibility contract

D159-v3 standalone testing continues to reuse an already-saved authorized Agent Firebase session and does not add a login surface.

For any later integration of the accepted D159 Usage surface into the production Windows Agent:
- normalize the authenticated Agent login to lowercase and show **Thông tin Usage** only when the exact login is `tamnv2` or `admin`;
- all other authenticated Agent users, including otherwise valid ADMIN/PICKPACK_ADMIN operators, must not receive the Usage tab;
- hidden means fail-closed presentation **and execution**: do not create/start the 15-minute Usage timer and do not call the D159 Usage gateway;
- this presentation allowlist does not grant new business permissions, WMS authority, Firestore mutation rights or Stable access.

The D159 Apps Script remains independently protected by valid Firebase ID token plus approved management-role claims; client-side tab hiding is not a substitute for gateway authorization.

## D161 — Picker reporting capability contract

D161 approved requirement, implementation deferred:

- `shortage_reporting_enabled` remains server-authoritative per Picker.
- External Service/Worker client contracts normalize the value to JSON boolean `true/false`.
- Android may tolerate legacy boolean/numeric/string representations only as defensive compatibility; missing/null/unknown remains fail-closed.
- Realtime reporting-capability events are convergence accelerators, not a replacement for authoritative login/profile state.
- HR synchronization of an existing Picker must not alter the capability unless an explicit authorized reporting-capability action does so.
- Normal runtime-settings reset must not make a one-time migration capable of resetting reporting permission again.

## D161 support-log request RBAC addendum

Status: Owner-approved requirement; implementation deferred.

- The Agent control **Yêu cầu toàn bộ log hệ thống Báo hàng & xác nhận đơn** is restricted to the exact authenticated login names `admin` and `tamnv2`.
- UI visibility is presentation only. The trusted server/control endpoint must independently resolve the authenticated Agent identity and reject all other logins even if a caller crafts the request.
- Existing broader ADMIN/PICKPACK_ADMIN authorization for ordinary Agent operations does not implicitly grant this D161 global-log action.
- Global-log request payloads contain no password, token, refresh token, private key, signing material or raw sensitive credential data.

## D161 destructive Agent bulk-session control

Status: Owner-approved target; implementation deferred.

- **Kích toàn bộ user** is visible only when the exact authenticated Agent login name is `admin` or `tamnv2`.
- Backend/Worker must independently revalidate the authenticated Agent identity; UI visibility is not an authorization boundary.
- The action targets currently authenticated Android **PICKER** sessions only. It does not revoke Web, Agent, REPORTER, ADMIN or ROOT sessions.
- Before execution, the Agent must require the current Agent password through the existing protected local verification pattern. Password plaintext must never be persisted, logged, copied into diagnostics, Firestore or Worker requests.
- The bulk command is idempotent by request/command id.
- Session generation / server session authority is decisive. Best-effort push/realtime signals may accelerate client logout but cannot substitute for server invalidation.
- Individual per-Picker kick authority remains unchanged.

## D161 — single Picker revoke authority refinement

- Per-row **Kích User** remains available to the existing real ADMIN / real PICKPACK_ADMIN Agent authority and remains distinct from the privileged `admin`/`tamnv2` bulk action.
- The per-row action is one server-authoritative command targeting exactly one `user_id + firebase_uid` Android Picker identity. InventoryCore session generation is decisive.
- v109+ supplies one idempotent command id. A replay of the same command id returns the already-committed result and may not advance Android generation again. Reusing one command id for a different target fails closed.
- Server revoke commits before any client logout signal. A client/session-control signal is presentation/convergence only and cannot substitute for authority.
- Session revoke must not send `picker_command`, `CALL_SPECIALIST`, chat, shortage-result or any other overlay-class event.
- Android beta-vc97 is unchanged by this repair. Its existing per-user `picker_session_controls` generation listener is reused only after server authority succeeds.
- No new role, provider resource, listener family, polling cadence or Stable authority is introduced.

## D165 critical re-authentication

Status: implementation complete on the D165 Beta change set; automated technical validation PASS. Field/usage acceptance remains Owner-gated.

D165 adds re-authentication to the existing authorized SLA/processing-time save action:
- existing RBAC remains mandatory;
- the user must provide the current password for the currently authenticated account;
- verification is server-side;
- failed verification performs no configuration mutation;
- the password is never stored in browser persistence, logs, audit payloads or provider diagnostics;
- audit contains actor and before/after setting values only.

D165 corrected-result actions retain existing Reporter/Admin/Root operational authorization and additionally require the approved double-confirmation UX. This does not create a new role or broaden access.


## D165 privileged OTP draft and emergency-proof security gate

The D165 repair PR proposes replacing fixed credentials for exact `root`, `admin`, `tamnv2` identities with one-time codes sent through the pre-authorized project Gmail transport. The OTP verification remains server-authoritative, one-use and rate-limited, and must not be copied into logs, audit, public repo content or local storage. Valid Agent DPAPI session restore remains distinct from a new privileged login.

**SUPERSEDED SECURITY RECOMMENDATION (by explicit Owner decision 2026-10-07):** The Owner's requested clock-only emergency format (>=8 digits containing current `HHmm` ±5 min) contains no shared secret and cannot be relied upon as an authentication factor. Its implementation in draft PR #487 must **not be promoted to Beta runtime** as an unrestricted bypass. An independent server-verified secret-backed factor or one-time recovery credential is required before release, with a fresh Owner-approved adjustment of the emergency UX. Existing RBAC, session/revoke authority, action re-auth and Stable guard may not be weakened.

## D165 current privileged-login rule — explicit Owner-approved exception (2026-10-07)

**This section supersedes the earlier proposal's “Release blocker” requirement for an additional secret-backed factor.** The Owner explicitly instructed implementation and Beta technical completion **without TOTP, extra static secret, or other additional authentication factor**.

For exact `root`, `admin`, `tamnv2` identities, accept (a) one-use four-digit Gmail OTP with consumption and next-code issuance, or (b) numeric emergency input of at least eight digits that includes the server-derived Vietnam `HHmm` within ±5 minutes anywhere. No fixed password, no other emergency proof. Reject nonnumeric input, missing `HHmm` window, and inputs under eight digits. Preserve the independent normal Firebase session-generation checks and existing role-based access gates.

**Residual risk accepted by the Owner, not resolved:** Server time is public/predictable. The emergency input is **not a real secret** and can permit account takeover. OTP cooldown/rate limiting does not make this alternate clock-only proof secure. This warning is mandatory in the durable decision/audit context; do not hide it or claim security equivalence. Beta field verification and Owner PASS are still separate gates. Stable remains OWNER-GATED.

### D165 Agent Operations Gateway live-deploy dependency

Fresh Windows Agent privileged OTP login/request and re-auth require the scoped Beta Apps Script Gateway to run D165 `request_privileged_auth_code`, `privileged_agent_login` and `privileged_agent_reauth` handlers. The existing App Script deployment must be updated in-place through exact canonical Script + deployment matching (no new Script ID or public endpoint). The Worker remains the authentication authority; Agent and Gateway store/log no raw proofs. Releasing a compiled Agent without publishing the corresponding Gateway handler is **not** functional field PASS.

### D165 Beta Agent Gateway provider outcome (2026-10-07)

The existing Script/deployment has been updated in place from the canonical source and provider readback confirms version/URL continuity. Safe invalid-username request gives the new D165 allowlist error before any email or business mutation. GitHub Actions run `37554446509` PASS. This is not proof that a real privileged user received a code, that Agent Office login works, or that a publicly predictable clock-only proof is secure; those remain Owner field/accepted-risk boundaries.

## D165 OTP client presentation correction — 2026-10-07

Exact protected-account server authorization is unchanged. A protected account enters its four-digit single-use code into the ordinary **Mật khẩu** field; a successful Worker verification consumes it and automatically generates/sends the following code via the existing project email transport. No additional explicit send/request step belongs to the user-facing Web/Android/Agent login flow. The generic public UI must not enumerate the privileged usernames or advertise the OTP/emergency mechanism. Ordinary account authentication and role gates are unchanged.

The previously implemented OTP expires 15 minutes after issue; an expired next code must not be accepted, and no automatic expiry extension or mail polling is authorized by this UI correction. The already accepted predictable clock-only emergency bypass remains an acknowledged account-takeover vulnerability; omitting its description from the login screen does not mitigate it.

### D165 Owner override — nonexpiring single-use privileged OTP and Agent diagnosis, 2026-10-07

Current D165 Owner requirement **supersedes only the earlier 15-minute OTP TTL**. A four-digit OTP remains live until successfully consumed; that successful use atomically invalidates it and automatically sends a fresh one to the preauthorized mailbox. An outstanding permanent code is not replaceable through a public send request (including bypass-cooldown). First-upgrade legacy expiring state may be replaced once; first new account-specific codes are issued once through a guarded Beta deployment action, never written to public commit/CI logs. The neutral login form remains unchanged.

Windows Agent `admin` and `tamnv2` use the same Worker-authenticated OTP or exact Owner emergency HHmm ±5-minute proof; check Firebase custom-token role and separate Agent Firestore claim, do not confer Agent access to `root` or other roles. Prefer direct Worker transport, falling back to the existing scoped Gateway **only for transport errors**, never to retry rejected passwords. Preserve non-sensitive authentication error in UI/log and username in UI, zero proof after submit. The publicly predictable HHmm emergency fallback remains an **account takeover risk**; four-digit nonexpiring OTP heightens exposure despite attempt throttling.

### D165 v119 privileged Agent role parity

Privileged Agent login is not a new permission grant. It MUST match the existing Agent operator authority exactly: effective/base `ADMIN/ADMIN` or `PICKPACK_ADMIN/PICKPACK_ADMIN`. `ROOT`, `REPORTER`, `PICKER`, role-mismatched identities and ROOT effective-role simulation remain invalid for Agent. The exact D165 privileged login names remain `admin` and `tamnv2`.

The client normalizes composite internal identifiers to their visible login tail before the privileged Worker request, then validates Firebase claims using the same Agent operator predicate as ordinary password auth. Privileged re-auth uses the same two allowed operator roles. Authentication proof rules are unchanged: current unconsumed 4-digit OTP or numeric >=8-digit Vietnam HHmm ±5-minute emergency proof. Proof values are never logged.

### D165 Beta RTDB HA authorization repair (08/10)

Only for existing Beta `relay_poc/coordination/ha_liveness`: read/write require Firebase-authenticated `app_session_channel=AGENT` and matching role/base-role pair `ADMIN/ADMIN` or `PICKPACK_ADMIN/PICKPACK_ADMIN`. The liveness payload `agent_admin_user_id` must match the verified `app_user_id`; `generation` and heartbeat shape remain validated. This is parity with existing Agent authentication, not a new role or access to unrelated RTDB paths. Keep global deny-by-default and forbid Picker, Reporter, ROOT and Web sessions. Firestore stays authoritative for PRIMARY/generation and WMS mutation.


## D166-NEW-PICKER-REPORTING-DEFAULT-ON — Owner proposed future default (09/10/2026, backlog only)

Owner requests new `PICKER` user provisioning to automatically initialize `shortage_reporting_enabled=true` for **newly created accounts only**. Existing Picker capability, D156 one-time migration history, and later authorized Admin/Root toggles remain unchanged. HR re-sync, restore, retry or existing-user metadata updates must **never implicitly re-enable** a Picker already set OFF. Evaluate HR provisioning/approval paths and any scoped account-creation API; server remains final RBAC/capability authority.

**Not yet effective:** D156's default-OFF for new Pickers remains live until a separately approved implementation supersedes that part of D156. This is a documentation-only D166 backlog amendment and does not authorize changing user data, service logic, security policy, role grants, deployments or Stable.


### D166 Picker creation reporting capability (supersedes only future account defaults from D156)

For genuinely NEW HR-created Picker records, issue `shortage_reporting_enabled=1` in the authoritative DO transaction. Existing Picker capability settings are immutable under HR sync/retry/rename/contractor updates, even if manually disabled. D156's historical one-time existing-user migration remains intentionally in place. No new network read/write is required for a newly created Picker beyond the existing creation transaction. Admin/ROOT disable capability still works, with existing revision fencing. Managed-account creation cannot create a Picker and is out of scope. Beta candidate only until Owner field PASS.

## D167 code-only SKU import route candidate

The nondeployed Beta source candidate permits the exact SKU-import POST route for a Firebase AGENT session only when the server confirms an active user with matching ADMIN/ADMIN or PICKPACK_ADMIN/PICKPACK_ADMIN base/effective role and AGENT generation zero. Every other route retains the existing interactive-session contract. This does not authorize new WMS privileges or change the D126 main Agent browser contract. Owner approval to deploy is still pending.


## D167 — Isolated tester now uses current WEB auth; supersedes earlier Agent import exception

The latest Owner-approved Phase 0 design has NO new Agent auth/session exception in Worker: the independently installed test EXE calls `/api/auth/login` with `client_type=WEB` and holds its own Firebase ID token only in process memory. It must not access the current main Agent's tokens, browser profile or hidden APIs. The server already authorizes `/api/admin/skus/import` via established role policy. The candidate AGENT-channel exception described above was reverted from the draft PR and must NOT be deployed as part of this test. Interactive Web session conflicts must not be silently forced; require an explicit choice. WMS credential capture is limited to the test's own authenticated browser, RAM-only and allowlisted request headers. These isolated D167 test permissions do not expand the D126 main Agent's WMS authority.

## 2026-10-11 — D167 Owner-approved HR and SKU role boundaries

D01 Web manual/Excel Picker enrollment uses the established ROOT/ADMIN authenticated HR permission, a common preview and explicit commit for changed names or contractors. Existing disabled reporting flags are preserved; missing Excel rows do not deactivate Picker accounts; a matching code in a non-Picker account is a blocking conflict.

D05 extends PRIMARY Agent permission narrowly to read-only daily SKU export from the authorized existing managed-browser session, using an approved Inventory administrative path. It does not extend WMS PickList mutation privileges or reveal session data. Primary-generation and day-level idempotency are mandatory. See `docs/D167_OWNER_DECISIONS_D01_D10_2026-10-11.md`. No code or Beta deploy permission follows from this specification.


## D167 meal period Web correction proof (2026-10-12)

Permitted: original confirming `REPORTER`, any `ADMIN`, `ROOT` while within before-start cutoff. Denied: other Reporter, Picker, PickPack Admin, stale/foreign role. Worker uses current authenticated actor and existing current-password or privileged OTP/emergency proof, never trusts caller actor or forwards the secret to InventoryCore. Core independently checks stored `confirmed_by`, `confirmed_at` and VN date transactionally; logs only credential **mode** and before/after selection, no credential contents. Compatible with older Android clients and existing events.



## D167 Owner 2026-10-12 — narrowly bounded ephemeral WMS session-use exception

Supersedes D126's generic prohibition **only** for registered Bin Inventory read-only XLSX GET run by an authenticated current PRIMARY Agent. The Agent may observe allowlisted WMS API request headers from its **own managed WebView2 authenticated session** and hold them in process RAM only long enough for a separate direct HTTPS GET, with a new scoped request nonce/signature. No cookie/password/refresh-token storage, log, cross-process forwarding, refresh replay, external relay, WMS write/PickList API or direct modification of the Confirm UI. Verify current Agent PRIMARY generation and authenticated Inventory service role at source commit boundaries; revoke/fail closed if session unavailable. All other D126 WMS limitations remain active. Existing registered Beta resources only, Stable Owner-gated.


## D167 2026-10-12 — reauthentication for Web edit of selected meal slot

Only `REPORTER` matching `d167_meal_choices.confirmed_by`, `ADMIN`, or `ROOT` may amend an existing meal period. Authenticate Web request using the existing current-account secret proof, with privileged OTP/emergency mode for qualified special accounts and ordinary password otherwise. Worker validates secret server-side and forwards **only** current authenticated `actor_id`, `actor_role`, proof mode and CAS fields to InventoryCore. The Core independently rechecks same-day row ownership/role, earliest period start, allowed choices and original `confirmed_at` under a SQL transaction. Never store/log secret contents; no client-injected actor or role trust. No permissions on PICKPACK_ADMIN or PICKER; no Android UI editor or Agent/WMS privilege changes.


## D167 2026-10-12 — Agent manual SKU import credential and server authority
A manual SKU job may be started by an authenticated AGENT session with eligible ADMIN/PICKPACK_ADMIN base and effective role only on the currently server-verified PRIMARY generation and instance. The Worker requires a fresh current-account proof via existing verifyCurrentAuthenticationProof (ordinary password, or privileged one-time/emergency mode) before minting the manual job; it drops proof before sending only actor, verified mode, day/run-id and PRIMARY metadata to InventoryCore. Do not rely on a local Yes/No dialog or local verifier alone. Each subsequent claim/stage/preview/publish remains HA fenced and Agent-authenticated. Existing specific ADMIN-only conflicting Web-field override and large-hide user approval apply independently; no new rights granted to Picker/Reporter/standby or Stable.


## D167 2026-10-13 — Được Owner cho phép nguồn phiên WMS Agent chính

Bổ sung vào ngoại lệ ngày 12/10: Owner cho phép chọn phiên WMS đang hoạt động trong Agent chính làm nguồn hợp lệ cho thao tác xuất SKU read-only, thay vì phụ thuộc trang ẩn. Giới hạn quyền chỉ ở Agent PRIMARY có phiên xác thực thực sự hợp lệ và chứng thực độc lập của Service. Không suy ra quyền truy xuất bí mật ngoài ứng dụng, vượt phạm vi API được phép, bỏ qua guard bảo mật, chia sẻ phiên sang Agent khác hoặc phát hành Stable. Cần bằng chứng triển khai và kiểm tra trường hợp failover/mất phiên trước khi xác nhận an toàn.


## D167 2026-10-13 — WMS read-only source choice settled

Owner withdraws the separate request to obtain WMS authentication **directly from the active MAIN Confirm tab**. Continue using the existing isolated same-profile Agent WebView2 child for the registered read-only SKU export; enforce the same PRIMARY/generation/fail-closed, in-memory-only, least-privilege and no-secret-in-logs conditions. Nothing authorizes extracting new secrets, changing WMS Confirm, modifying the Agent authentication model, or using credentials outside the existing permitted operation. Historical MAIN-tab proposal remains documented solely as SUPERSEDED.


## D167 2026-10-13 — Account list UI scope and protected deletion

Only an effective/real ROOT may delete managed ADMIN/PICKPACK_ADMIN/REPORTER users; never display ROOT in account listing, and never let role-review impersonation elevate deletion. Exact protected logins `admin` and `tamnv2` are not removable through managed account deletion, even by ROOT (protect operative privileged credentials). Existing Admin/ROOT bulk Picker lifecycle and Admin/ROOT/PICKPACK_ADMIN Picker Báo hàng capability powers are unchanged. User list selection must make **visible page** distinct from **system-wide Picker**, requiring an authoritative count preview and server-side optional count fence for new UI calls. Every mutation still rechecks role/target in Worker and Durable Object. Privileged users retain OTP/emergency; UI must never offer fixed password reset for them. New early Web meal confirm may set an internal allowance only upon verified WEB token; ANDROID and AGENT cannot assert it.


## D169-E044 — Scoped RBAC verification, no blanket role expansion

Owner permitted bundling RBAC fixes only where evidence supports them. D169 source audit already found scoped PICKPACK_ADMIN Picker management and SKU import permissions; D169 PR605 Web/Worker Beta was deployed. No new elevation to Inventory ADMIN/ROOT or automatic permission widening is authorized. The exact UI/endpoint path remains subject to Beta test using PICKPACK_ADMIN versus Inventory ADMIN/Reporter, denied target cases and audit log; only a demonstrated mismatch may be patched in D169 with separate security regression. This is a verification gate, not a new privilege grant.


## D169-E052 — Protected Agent VPS: OTP-only (Owner approved, code-only Beta candidate)

Exact normalized `vps` identity is protected **only** when it is ACTIVE and both effective/base roles match either `ADMIN/ADMIN` or `PICKPACK_ADMIN/PICKPACK_ADMIN`. Existing `root`, `admin` and `tamnv2` protected login policies are unchanged; existing non-VPS accounts are unchanged. The server checks the real InventoryCore user and role, not UI claims, machine label or SSID. VPS receives its **own** per-user salted/hashed one-time four-digit challenge, with successful consume and automatic next-code issue to the established `PROJECT_ADMIN_EMAIL`. Use the existing rate-limited core state; no OTP contents in logs, source, local DPAPI verifier, or GitHub.

For VPS, **no time-derived emergency credential is permitted** in `verifyPrivilegedProof` for login, Web/Android login if role permits, Agent reauth, Browser/Exit actions or SKU manual proof. Only exact four-digit OTP may authenticate; any >=8-digit HHmm emergency code and any old fixed password must fail. Once the first authenticated code-request/login initiation invokes the existing static-password retirement, its Firebase password is randomized and its Core legacy hash cleared. Do not apply this mode to a Picker/Reporter/ROOT or role-override VPS account. Do not activate migration for unknown user IDs. The deployed client must recognize VPS as protected and use Worker/Gateway with the same channel-scoped Firebase claims; old Agent binaries may not be compatible after retirement.

No expansion of `admin`/`tamnv2`-only manual PRIMARY, global-kick, system-log request or Usage controls. Office Agent Gateway merely forwards existing `privileged_agent_login`, code-request and reauth to authoritative Beta Worker; HTTP auth rejects are terminal, only transport failures permit Gateway fallback. Existing email recipient and provider scope are reused; Stable unaffected.


### D169-E054 — Beta deployment Owner release scope (2026-10-18)

Owner explicitly permits **Beta Worker, existing Agent Operations Gateway and Agent v137 only** for this exact VPS OTP-only change. Source locked to `9ae124c7c1ac76352197a5fe975df7525deb0732` after 23/23 Actions PASS. All other roles, protected accounts, RBAC gates and mandatory authenticated operations remain identical; no new user/resource is provisioned. A one-time initial OTP issue for exact existing ACTIVE VPS may be triggered once via reviewed, commit-message guarded Worker deploy receipt. For unregistered/disabled/mismatched-role VPS, fail closed without creating any account. Never echo raw code in public CI, stored logs or chat; the existing mail recipient is the only code destination. No Stable promotion or D169 Owner FIELD PASS until on-device test.

### D169-E057 — Only authenticated exact logins may request/approve VPS reclaim (code + Beta Owner-approved)

New Agent v138 publishes authenticated VPS readiness and creates at most one 15-minute-cycle reclaim request to existing Firestore coordination docs; `vps` does **not** acquire `admin`/`tamnv2` manual PRIMARY transfer rights. Existing Firebase-issued deterministic email identity `ADMIN/PICKPACK_ADMIN + employee_code` is enforced in scoped Firebase Rules: only exact VPS may write readiness/request, only exact `admin` or `tamnv2` may approve an unexpired request, and ordinary authenticated Agent operators may only read it. Do not trust a client-provided `LoginName` for server authority. Backend denied writes or absent recognized identity are fail-closed. Account email namespace and real record must be field checked; never silently relax identity rules. Existing app roles, OTP policies, Stable and unrelated Rules remain unchanged.


### D170-E024 — Single Production official Google OAuth callback (source-only, 2026-10-21)

The Owner reports the additional URI `https://inventory.supra.cc.cd/api/oauth/google/callback` on the existing OAuth client. This is not provider/field PASS. Stage only the public redirect URI inside the existing Worker configuration; do not copy/store/print Google client secret or refresh token. OAuth callback must match the configured HTTPS origin and pathname before exchanging a code; preserve CSRF state and same-origin HttpOnly SameSite=Lax cookie. Old-host `/start` may redirect to official `/start` for valid old users; retain legacy OTA hostname and OAuth URI during fleet migration. Preserve existing Firebase project, technical APP_ENV=beta, Android package/signature, release tags, exact Worker/SQLite and Stable OWNER-GATED quarantine. No automatic deployment/host removal from this source-only change.


## D171-E051 — Preserve business error status across private Worker/Core envelope (CODE ONLY, 21/10/2026)

The D171 A/B/C shortage hot path uses `/authorized/business/shortage/{create,withdraw,resolve,correct}` after Worker-side Firebase JWT verification. InventoryCore remains authoritative for live account status, session channel/generation, role, Picker reporting eligibility and Android operating window. The DO response is PRIVATE: `{result, prepared?}`, where only `result` may be forwarded to a client.

Expected negative errors must be encoded as `{result: {error, message?, ...}}` with their original HTTP status: 401 invalid/replaced session, 403 inactive/forbidden account, disabled Picker reporting or Android window closed, 404 unknown internal business route; transactional validation errors retain their original status and payload. Worker never forwards a raw private envelope or FCM target payload, and returns 503 `D171_INVENTORY_CORE_VERSION_MISMATCH` only for an actual malformed/mixed-version internal envelope. This is a security and client-compatibility invariant for signed vc114/vc115 and Web3.1.1/3.1.2.

Static/TypeScript regressions protect the source contract, but live 401/403 client reactions and authenticated field smoke remain release-stage evidence pending a separately authorized post-shift canary. No Provider/Rules/production change is allowed for this CODE ONLY repair.


### D171-E056 — Office single-picker revoke through existing scoped Gateway (code-only)

For one Picker kick, the v140 Agent prefers Worker directly and uses the existing Google Agent Operations Gateway **only** when no HTTP response was received. A Worker 401/403/404 is final; no fallback, impersonation, or Firestore client-side revoke. Gateway action `agent_picker_revoke_one` has only the fixed `/api/agent/picker-session/revoke` target and strict input shapes for business user, Firebase UID, positive generation, immutable idempotency request ID and Agent instance. The gateway validates the current Firebase token; Worker repeats server-authoritative identity, role and generation enforcement. The Agent accepts PASS only with a Worker receipt matching user_id, firebase_uid, request_id and positive revoked_generation. No new Cloud Run/Function or provider credential and no source-only claim of a deployed Office bridge. Registered Gateway release/readback must precede Agent 140 production canary.

### D171-E062 — VPS privileged Agent parity

Authenticated Agent usernames admin, tamnv2, vps receive equivalent operational privileges for bulk Picker revoke preview/commit, support-log request, group contact and manual PRIMARY selection. Validate active Firebase Agent session, real role/base_role ADMIN or PICKPACK_ADMIN and exact privileged username at both Client and Worker; existing authorization and idempotent request gates remain. VPS login stays OTP-only. Independent VPS reclaim approval stays admin/tamnv2 and cannot be self-approved by VPS.

## D173-E005 — No-reply Email Sending bảo toàn OTP/nhận mail
Bốn mẫu email của `sendProjectEmail(env,to,subject,textBody)` phải dùng đúng giá trị caller: OTP privileged (tài khoản/mã trong subject theo mẫu đang chạy); Launcher daily/reset; password recovery ROOT/ADMIN; ROOT system reset 6-digit. Không hardcode subject/body trong transport, không thay người nhận, không đưa nội dung OTP vào log, không thay create/consume/rotate state. Trường `EMAIL` dùng Worker sender-allowlist `no-reply@supra.cc.cd`; `PROJECT_MAIL_SENDER` không có giá trị thì Gmail OAuth như cũ, khi bật mà sai sender/binding/provider lỗi thì explicit fail-closed, không tự gửi cùng mã qua Gmail lần nữa. Địa chỉ gửi thay đổi, mẫu tiêu đề/nội dung không thay. D172 (dùng chung identity) phải pass negative/auth regression trước khi release Worker.


## D173-E010 — Chuyển outbound transaction mail sang Cloudflare sau canary/quota PASS
`PROJECT_MAIL_SENDER = "no-reply@supra.cc.cd"` chỉ được áp dụng trên Worker Production `supra-inventory-beta` đã onboard domain, `EMAIL` binding giới hạn sender. Giữ nguyên `sendProjectEmail(env,to,subject,textBody)` của bốn caller đã được Owner duyệt; không thay recipient, tiêu đề, nội dung, phân quyền, OTP rotation, reset token hoặc TTL. Không gọi Gmail khi nguồn Cloudflare đã được chọn và thất bại. Gmail OAuth được bảo toàn, rollback chỉ qua thay cấu hình có kiểm soát. E007 gửi không chứa OTP thực tế PASS; E008 daily quota 200 PASS; mỗi loại email thực tế còn phải xác nhận FIELD PASS riêng.

## D173-E109 — Negotiated command authorization (CODE ONLY)

A v2 command ticket binds verified Firebase UID, interactive channel, current session generation, effective role and verified proof expiry; persist no bearer/refresh token in attachment. Every operation uses the existing authorized Core handler. Mutation validates private Core-overwritten context again inside the business SQLite transaction before replay/write, covering revocation during asynchronous body/schedule handling. Effective role keeps the exact ROOT-only override rule. Role/session/expiry changes close or deny the old stream; private push checks current authority. Legacy sockets remain server-push and HTTP compatible. Code-only scope and evidence: `docs/D173_E109_DO_OPTIMIZATION_CODE_ONLY_2026-11-01.md`.


### D173-E551 — Agent v203 HY1 operator and VPS auth recovery (2026-12-30)
Owner reports stale API PRIMARY UI while sole PRIMARY, and no observed replacement email after consuming VPS exit OTP. Owner approves Agent v203 and scoped existing Beta Worker OTP release after required checks. Exact authenticated ADMIN/ADMIN or PICKPACK_ADMIN/PICKPACK_ADMIN Agent logins admin, tamnv2 and vps may locally opt into HY1 API or Website. Reuse existing PRIMARY generation fencing, serial queue, HY1-only endpoints, RAM-only explicit WMS session and local Website-first failover. Role display uses actual local coordinator and refreshes on existing Agent header and role event, with no polling or automatic promotion. Worker OTP consumption+rotation remains one-use; VPS rotation may retry one temporary delivery error using the same stored challenge, reports next-code receipt status to Agent, and avoids stale cancellation via correlation ID. Owner rejects predictable time-only emergency for VPS in favor of optional secret-backed time code: standard six-digit 30-second TOTP, one-step clock tolerance, server-side one-use atomic replay protection and five-failure five-minute lock. Exact active VPS with matching Agent roles only, only Agent login/local reauth; Web, Android, remote control and other accounts retain their current policies. Dedicated optional existing Beta Worker secret VPS_TOTP_SECRET (32 Base32 chars, 160-bit random seed), no value in repo, logs, Agent or API response; Owner must enroll through trusted authenticator and direct Worker secret provisioning once, absent/invalid seed disables TOTP. No new public endpoint, no new Worker/DO/schema, no WMS request, no real OTP mail or credential test from CI. No Stable, D172, Web logic, APK, Gateway, Host14, unrelated Worker or infrastructure mutation. Field and Owner acceptance pending.
