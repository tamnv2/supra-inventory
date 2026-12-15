# SUPRA Session Link Test — Active SSO QA candidate

Package `vn.supra.sessionlinktest`, Android 10+. Separate from production Báo hàng. Uses the existing Inventory and Firebase project. No Picklist, shortage reporting, WSM, Firestore/RTDB business listeners or business mutations.

## Exact QA configuration (fail closed if missing)
- Build the QA APK with SESSION_LINK_FIREBASE_API_KEY, SESSION_LINK_QA_EMPLOYEES (dedicated existing Picker QA accounts), SESSION_LINK_LAUNCHER_CERT (SHA-256 signer of the exact Launcher APK).
- Build the paired Launcher with SESSION_LINK_QA_CERT (SHA-256 signer of the exact QA APK). Debug signing can change between independent CI builds; never reuse a stale pin. Do not change production signing or share passwords.
- Server binding PDA_SESSION_LINK_QA_SCOPE_JSON is a JSON array, max 20 unique device keys, one exact `{device_key, employee_codes, cert_hash}` per designated QA PDA (1–20 dedicated QA MNVs for employee-switch tests); use actual approved QA identities and exact QA APK signer. Missing/invalid scope denies all QA exchange routes. No operational account is implicitly included. Do not configure or deploy the binding before the exact release gate and Owner QA scope are confirmed.
- Existing Worker paths are unchanged byte-for-byte except the isolated default-denied QA region. Core and existing privileged auth source are protected by CI.

## Protocol
Confirmed borrow -> exact authenticated one-use 60-second prepare/consume -> Firebase custom token -> explicit two-way package/UID/certificate-pinned Binder call -> actual Firebase sign-in and /api/auth/me -> exact ACK. Token is never broadcast or placed in the custom local journal. QA scope and Picker role are checked on the server; no force login. The existing sync conveys QA link status only to opt-in clients. Return or stale generation fences the local state and revokes the exact backend generation. A suspended/unavailable package is never unlocked automatically. A lost consumed grant must not be automatically reused.

Standalone manual login when Launcher is absent uses existing Android login/logout (no force) and dedicated QA users only. Do not test operational accounts. No live auth calls from build CI.

## Acceptance
CI build success is not live Firebase or physical PDA acceptance. Verify Android 10/11 with the exact pinned artifacts, device/MNV configuration, automatic login even when UI-locked if Android allows IPC, actual logout on return/kick, app missing, no Launcher/manual login, process death, no duplicate generation and old callback fencing. A system-level suspension that prevents execution must be reported pending/uncertain, not authenticated. Production Báo hàng remains unchanged until Owner separately accepts the test.
