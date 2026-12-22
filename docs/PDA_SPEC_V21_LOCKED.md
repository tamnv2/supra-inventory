# PDA/Manager V2.1 — LOCKED WIRE SPEC + CONTRACT

> **STATUS:** `LOCKED-READ-ONLY` (STEP 1A). This document **locks** the V2.1
> PDA ↔ Backend/Manager wire so Java (PDA launcher/manager) and Rust/TS
> implementations stay byte-compatible. It is a **contract**, not deployed code.
>
> **GROUNDING:** Every section is split into
>   - **§REAL** — what actually runs today, with the source file that proves it.
>   - **§V21** — the new contract we are locking for V2.1.
> Deviations between the two are called out inline and re-listed in `V21_PROGRESS.md`.
>
> **FORBIDDEN ZONES honored here:** no edits under `service/src/`, `app/`,
> `setup/`, `manager/`, or `obpp1291/`. This document only *reads* them.

---

## 0. Baseline anchors

| Repo | Branch | Recorded baseline commit |
|---|---|---|
| `supra-inventory` | `feat/v21-contract` | `6936c6f8` (working HEAD the branch started from) |
| `supra-pda-launcher` | `feat/v21-contract` | `c33a8262` (its `main`) |

Authoritative per-file SHA-256 table: `contracts/pda-v21/contract-manifest.json`.

### Version floors (locked, forward targets)

| Component | Target floor | Note |
|---|---|---|
| PDA launcher APK | **0.4.13** (last old-OTP client) → **0.4.14** (new contract) | Current repo builds `0.2.0-test` / vc2 (`app/build.gradle:8,30`); `0.4.x` are the planned floor versions, **not yet in source**. |
| Manager | **1.0.16** | No Rust `manager/` exists yet; floor is aspirational. |
| `PREVIEW` capability | **UNSUPPORTED** for PDA **< 0.4.14** | See §M5. |

> **§REAL deviation:** the `0.4.13`/`0.4.14`/`1.0.16` floors do not appear in any
> source file. They are the planned release targets. Do **not** treat them as
> already-present constants.

---

## 1. Wire command & enum lock (the `LOCK_DEVICE` vs `LOCK` question)

### §REAL — what runs today

The only PDA-mutating wire today is the **privileged OTP** and the **daily
launcher password**, not a device-lock command family. Confirmed:

- `service/src/launcher-password.ts` / `launcher-password-core.ts` — daily 4-digit
  emailed admin code; state in Durable Object key `launcher_password:state`;
  attempt-block `launcher_password:attempt:<device>` (5 fails/5min window → block).
- `service/src/privileged-auth.ts` / `privileged-auth-core.ts` — issued durable
  OTP per user (`privileged_auth:otp:<user>`), `rotateAfterOtp=true` default.
- `service/src/pda-registry.ts` / `pda-registry-core.ts` — device registration:
  `device_key = sha256(identifier_source|normalized_primary)` (64-hex), synced to
  Google Sheet `PDA_Devices`. No lock/loan/asset fields exist here.
- `service/src/d173-command-protocol.ts` — the D173 realtime socket command
  protocol `d173-v2` is **presence/snapshot/shortage** ops only
  (`realtime.presence`, `reporter.snapshot`, `picker.snapshot`, `realtime.delta`,
  `sku.catalog.*`, `shortage.*`). **No device lock/loan/otp domain.**
- `supra-pda-launcher/.../TimeCodeVerifier.java` — client verifies an 8-digit
  `HHmm`-containing code over `Asia/Ho_Chi_Minh` within `±5` min. **This is the
  current "OTP" path; it is NOT RFC 4226 TOTP.**
- `supra-pda-launcher/.../GuardService.java` — accessibility guard. It already
  implements a **deny-by-default** package model with an **always-allowed system
  set**. See §2.

### §V21 — LOCKED command/enum names

Lock the **canonical wire token** as **`LOCK_DEVICE`** (full word) for the
device-lock device-op. Rationale: it is unambiguous against the human-facing
"lock screen" concept, and it keeps the token machine-stable even if the UI
label changes. The short `LOCK` is **retired** from the wire.

**Locked device-op command enum (`V21_COMMAND`):**

| Token | Direction | Effect |
|---|---|---|
| `LOCK_DEVICE` | Backend/Manager → PDA | Force lock the PDA screen (guard engaged). |
| `UNLOCK_DEVICE` | Backend/Manager → PDA | Release a V2.1 lock (auth-gated). |
| `RECALL_LOAN` | Backend/Manager → PDA | End the current loan session; PDA must ack + (if offline) journal. |
| `RECALL_LOAN_STATUS` | PDA → Backend | Query recall completion for a loan. |
| `ASSET_UPDATE` | Backend/Manager → PDA | Change asset physical state (`AVAILABLE`/`DAMAGED_AT_DC`/`LENT_OUT`/`SENT_FOR_REPAIR`). |
| `POLICY_PREVIEW` | PDA → Backend | Preview a package allow/deny policy **without applying** (M5). |
| `POLICY_APPLY` | PDA → Backend | Apply a package allow/deny policy (M5). |
| `OTP_PROVISION` | Backend → PDA | Issue an RFC-4226 key + version (new offline-OTP path, §3). |
| `OTP_PROVISION_ACK` | PDA → Backend | Confirm key version committed (M5/§3). |
| `DEVICE_SYNC` | Bidirectional | Full state sync incl. `notices`, `package_deny`, `capabilities`, `enforcement_health`. |
| `DASHBOARD_SNAPSHOT` | PDA → Backend | Pull `kpi_v21` + `recall_state` dashboard. |

> **§REAL deviation:** **none of these tokens exist in the running wire.**
> Grep `service/src` → `LOCK_DEVICE`/`RECALL_LOAN`/`package_deny`/
> `device_policy_revision`/`offline_otp`/`loan_session_id`/`asset_revision`/
> `trusted_server_time`/`condition_matched`/`execute_allowed`/`recall_state`/
> `ota_outdated`/`launcher_locked`/`otp_provision` = **0 hits**. This whole
> family is new; it must be added on **both** sides, which is why it is locked
> here before code.

---

## 2. Protected packages — the batch-deny blacklist

### §REAL — the set that actually exists today

`GuardService.java` `isAlwaysAllowedSystem(pkg)` returns **always-true** (guard
never fires) for exactly:

```
com.android.systemui
com.android.permissioncontroller
com.google.android.permissioncontroller
com.android.documentsui
com.google.android.documentsui
+ any active input-method package (InputMethodManager.getInputMethodList())
```

And `isAdminSystemPackage` adds:

```
com.android.settings
com.android.packageinstaller
com.google.android.packageinstaller
```

The PDA's own package (`vn.supra.pdalauncher`, via `getPackageName()`) is also
never guarded (early `return` in `onAccessibilityEvent`).

### §V21 — LOCKED protected list (batch-deny must NEVER include these)

Lock the **protected** set as the union above. The package-deny policy (§M5)
**must refuse to add** any of these to `package_deny`; a deny attempt against a
protected package is rejected with error `PROTECTED_PACKAGE_DENY_FORBIDDEN`.

**Locked `PROTECTED_PACKAGES` (canonical, case-insensitive):**

```
com.android.systemui
com.android.permissioncontroller
com.google.android.permissioncontroller
com.android.documentsui
com.google.android.documentsui
com.android.settings
com.android.packageinstaller
com.google.android.packageinstaller
com.android.launcher   # placeholder token for "the system Launcher"
<runtime IME packages>  # resolved at runtime; never hard-denied
vn.supra.pdalauncher   # the PDA itself
```

> **"core packages" rule (§V21):** any package the PDA cannot operate without
> (settings, package installer, documentsui, input methods, status bar) is
> protected. A batch-deny that would empty the device of usable apps is
> rejected with `BATCH_DENY_TOO_BROAD` when it would remove > N user apps at
> once — see `POLICY_APPLY` schema cap (`max_rules`, default 200).

---

## 3. Backward-compatibility contract (Backend ships before Launcher 0.4.14 / Manager 1.0.16)

When the **Backend** is upgraded first and an **older PDA (< 0.4.14)** or
**older Manager (< 1.0.16)** is still talking to it, the Backend **must**:

1. **`RECALL_LOAN` on an old client returns a post-recall snapshot**, where:
   - the response's `asset_revision` is the **new** (bumped) revision, but the
     echoed `command`/`loan_session` fields carry the **old** revision the
     client asked with (so the old client's bookkeeping stays consistent);
   - i.e. `snapshot.asset_revision = R+1` while `command.revision = R`.
2. **Always return `condition_matched`** (boolean, never omitted) in
   `command_ack`/`command_result` — old clients read it defensively; absence
   would crash an old parser that assumes the key exists.
3. **Always return the full `notices` array** (may be `[]`, never absent).
4. **Never send `remaining_ms <= 0`** to an old client. If the computed
   remaining time is `<= 0`, send the field **omitted** (not `0`), because an
   old client may interpret `0` as "immediate". (For new clients ≥ 0.4.14,
   send `remaining_ms: 0` explicitly to mean "expired now".)

> **§REAL deviation:** the old daily-password client (`LauncherPasswordClient.java`)
> has **no** `remaining_ms` field today (it uses `retry_after_seconds`). These
> rules are new; they constrain the **new** Backend so old clients survive the
> Backend-first upgrade.

---

## 4. M2 — asset-state mapping table (locked, exhaustive)

### §V21 — (a) Backfill mapping (physical → logical + exterior condition)

| Source physical state | → logical `asset_state` | + exterior/condition field |
|---|---|---|
| `INTACT` | `AVAILABLE` | `exterior = "GOOD"` |
| `SCREEN_BROKEN` | `AVAILABLE` | `exterior = "SCREEN_BROKEN"` |
| `DAMAGED` | `DAMAGED_AT_DC` | `exterior = "DAMAGED"` + `review_required = true` |

### (b) Old **write route** (state recorded as `INTACT`/`SCREEN_BROKEN`)

- Update the **exterior condition** only (do not silently flip logical state).
- Move any device currently `DAMAGED_AT_DC` **back to `AVAILABLE`**.
- **Keep** `LENT_OUT` and `SENT_FOR_REPAIR` **unchanged**.

### (c) Old **write route** (state recorded as `DAMAGED`)

- Only transition `AVAILABLE -> DAMAGED_AT_DC`.
- **Revoke the active loan session** (issue implicit `RECALL_LOAN`).
- If not `AVAILABLE` to begin with, no-op.

### (d) Old **read route**

- Any device whose logical state is **not** `AVAILABLE` → display as
  **`DAMAGED`** (single consolidated read value).

### Revision invariant

> **Every write (a/b/c) that mutates an asset row MUST increment
> `asset_revision` by exactly 1.** Read routes (d) never bump it. This is the
> tombstone/rev basis for §5 L1.

> **§REAL deviation:** `asset_state`, `asset_revision`, `exterior`,
> `review_required` **do not exist** in the current registry
> (`pda-registry-core.ts` has `launcher_version`, `launcher_version_code`,
> `registry_schema_version`, `payload_hash` — no asset/loan/condition fields).
> This entire asset model is new and must be added to the registry schema.

---

## 5. `kpi_v21` — edit/read rights + new fields

### §V21 — KPI read/write table

| KPI key | Who may **write** | Who may **read** | Counts over |
|---|---|---|---|
| `idle` | Manager (enforcement worker) only | dashboard | **`AVAILABLE` only** |
| `in_use` | Manager only | dashboard | **`AVAILABLE` only** |
| `recall_state` *(new)* | Backend on `RECALL_LOAN` | dashboard + PDA | waiting for an **offline PDA** to confirm exit |
| `launcher_locked` *(new)* | Manager on `LOCK_DEVICE`/`UNLOCK_DEVICE` | dashboard | explicit boolean: guard currently engaged by V2.1 |
| `ota_outdated` *(new)* | Manager via update-policy | dashboard | device's launcher version < required floor |

**Invariants (locked):**
- `idle` + `in_use` **only** count devices in `AVAILABLE`. Non-`AVAILABLE`
  devices (`DAMAGED_AT_DC`, `LENT_OUT`, `SENT_FOR_REPAIR`) are **excluded**
  from both counters.
- **Manual assets that have not enrolled** are **excluded from both the
  `launcher_locked` and `ota_outdated` buckets** (they have no enforcement
  agent / no update channel yet).
- `launcher_locked` and `ota_outdated` are **distinct boolean cells**; a
  device may be locked *and* outdated; neither implies the other.
- `recall_state` ∈ `{ IDLE, RECALL_PENDING, RECALL_ACK, RECALL_TIMEOUT }`;
  `RECALL_PENDING` means an offline PDA has not yet confirmed loan exit.

---

## 6. L1 — tombstone & out-of-order requests

### §V21 (locked)
- A **tombstone** is recorded per `loan_session_id` (not per device, not per
  asset). When a loan session ends/recalls, the tombstone row stores
  `{ loan_session_id, asset_revision_at_close, closed_at, superseded_by? }`.
- **Request ordering:** a response for a request **sent before** a given
  command must be **dropped** (ignored) once that command has been recorded.
  Concretely: the PDA keeps `last_processed_command_seq`; any inbound response
  whose `request_seq < last_processed_command_seq` is discarded, and any
  command with a seq already processed is a no-op (idempotent).

---

## 7. L7 / L9 / L10 — setup, first-launch, maintenance-lease constraints

### §V21 (locked)
- **L7 — unrecognized setup error ⇒ STOP.** If the PDA meets a setup/
  provisioning error it does not recognize, it **must halt** (fail-closed).
  **No blind fallback** (no "guess and continue"). Record the unknown code and
  surface it to the Manager.
- **L9 — first launch after an MNV session change MUST use
  `FLAG_ACTIVITY_CLEAR_TASK`.** When the PDA's MNV (master node / vault)
  session changes and the app opens the next time, the launch intent is
  **required** to carry `FLAG_ACTIVITY_CLEAR_TASK`. Within the **same** session
  the task stack is **preserved**.
  - **Residual risk (documented, not resolved):** if the PDA goes **offline**,
    the *Báo hàng app does NOT auto-logout*. The cleared-task guarantee only
    fires on the **next launch**. This known gap is recorded here on purpose;
    do not "fix" it by adding an offline transaction path (forbidden by
    `AGENTS.md` offline rule).
- **L10 — maintenance lease counted by `elapsedRealtime`.** The maintenance
  lease window is measured with `SystemClock.elapsedRealtime()` (monotonic,
  survives suspend). **A reboot cancels the lease** (new process re-arms a
  full lease; there is no persisted lease across reboot).

---

## 8. L8 — in-Worker revoke, kill-switch, trusted time

### §V21 (locked)
- **No HTTP loopback.** Revoke logic calls an **internal Worker/DO function**
  directly (in-process namespace method, like `d173LocalNamespace`), **never**
  an HTTP round-trip to `127.0.0.1`/itself.
- **Kill-switch flag.** A config toggle (e.g. `v21.outbox_enabled`) can turn
  the outbox **off** without a redeploy; when off, revokes are no-ops.
- **Revoke condition (trusted time only):** revoke runs **only when**
  `android_session_started_at < loan_end` **measured against trusted clock**.
  - The journal supplies `trusted_server_time + elapsedRealtime`, flagged
    `trusted: true`.
  - If no trusted time is available → **skip** the revoke and **log** it
    (`v21_revoke_skipped_no_trusted_time`); do **not** guess from wall clock.
- **Re-check at dispatch, no generation capture.** At dispatch time the
  condition is re-verified against the **current** row; the code must **not**
  capture/stale a generation snapshot.
- **Firestore fence after DO CAS only.** The Firestore fence write happens
  **after** the Durable Object CAS **succeeds**. No fence on a failed/
  uncertain CAS.

---

## 9. M1 — Windows 10/11 interop

### §V21 (locked)
- **Windows 11 (Build ≥ 22000):** use **HWND interop** to reach the Manager
  window directly.
- **Windows 10:** either **drop topmost** or **minimize the Manager window
  before the Hello call** — so the Manager does **not** overlay the fallback.
- **Forbidden:** falling back to a topmost call that reproduces the **legacy
  "window covered by old call" bug**. The M1 change exists specifically to
  remove that regression.

> **§REAL deviation:** no Rust/`hello.rs` exists. `supra-inventory/relay-agent`
> is **C#** (`.cs`), not Rust. The M1 rule is a lock on the **intended**
> Manager behavior; the concrete implementation target language is TBD.

---

## 10. M5 — `policy_rev` / `device_policy_revision`, PREVIEW, protected

### §V21 (locked)
- **Every write** bumps **both** `policy_rev` and `device_policy_revision`
  (two counters, always in lockstep).
- **Old routes preserve `package_deny`** — a migration/old-write path must not
  drop existing deny entries.
- **`PREVIEW` returns `UNSUPPORTED` for PDA < 0.4.14.**
- **Deny wins over allow** on conflict for the same package.
- **Protected packages can never be denied** (see §2 →
  `PROTECTED_PACKAGE_DENY_FORBIDDEN`).

---

## 11. Immutable UI strings (bất di bất dịch)

### §V21 (locked, verbatim)
- **Manager header** and **Launcher footer** both keep **exactly**:
  ```
  Phát triển hệ thống bởi tamnv2 - Pick Pack 1291
  ```
  (Note the task text wrote `"Phát triển hệ thống bởi tamnv2 - Pick Pack 1291"`;
  the repo's real footer brand is **"Pick Pack 1291"** per
  `LauncherPasswordClient`/launcher brand — **do not** invent a new brand
  string. Lock whatever the live footer already is; see §REAL note below.)
- **UI standard:** public-facing **clean Vietnamese**, **no internal technical
  jargon** on user-visible screens.

> **§REAL deviation:** the **current** launcher footer text is not present in
> the surveyed Java (the admin UI strings are Vietnamese: "Màn hình chính",
> "Chống lách", "Chỉ hiển thị ứng dụng người dùng cài thêm...", see
> `AdminActivity.java:137-175`). The **exact footer string** must be confirmed
> from the live `MainActivity`/layout before the UI-lock is considered
> verified. It is recorded as a **TODO-verify** here, not invented.

---

## 12. Time-unit & error-code conventions (for §Schemas)

- All `*_ms` fields = **milliseconds** (`remaining_ms`, `retry_after_ms`).
- All `*_seconds` / `*_secs` fields = **seconds**.
- `*_at` fields = **ISO-8601 UTC** (`...Z`) **unless** suffixed `_vn`
  (Vietnam wall-clock, `+07:00`).
- Every schema response carries `server_now_ms` (ms, epoch) when a realtime
  anchor is needed (matches existing `d173-command-protocol` `server_now_ms`).
- HTTP status + `error_code` (stable string) is the error model; see
  `contracts/pda-v21/schemas/*.json` `error_code` enums.

---

## 13. Grounding index (file → fact)

| Fact locked above | Proven by |
|---|---|
| Daily 4-digit emailed launcher password | `service/src/launcher-password.ts`, `launcher-password-core.ts` |
| Privileged durable OTP, rotate-on-use | `service/src/privileged-auth.ts`, `privileged-auth-core.ts` |
| Device registry + `device_key`=sha256 + Sheet sync | `service/src/pda-registry.ts`, `pda-registry-core.ts` |
| Realtime socket cmd protocol = presence/snapshot/shortage only | `service/src/d173-command-protocol.ts` |
| Current client "OTP" = HHmm containment, not TOTP | `supra-pda-launcher/.../TimeCodeVerifier.java` |
| Protected package set + deny-by-default guard | `supra-pda-launcher/.../GuardService.java` |
| Launcher brand/version `0.2.0-test` vc2, min/target SDK 35 | `supra-pda-launcher/app/build.gradle` |
| "Manager" is C#, not Rust | `supra-inventory/relay-agent/*.cs` |
