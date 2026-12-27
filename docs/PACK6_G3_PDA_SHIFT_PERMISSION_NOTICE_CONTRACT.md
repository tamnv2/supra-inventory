# PACK 6 • G3 • Hợp đồng Backend PDA: Ca, Báo cáo quyền & Trạng thái hiển thị tin

> Tài liệu đặc tả bổ sung cho `contracts/pda-v21` (không chỉnh sửa các fixture/schema đã ghim trong `contracts/pda-v21/` để tránh lệch mirror giữa `supra-inventory` và `supra-pda-launcher`).
> Tất cả ví dụ request/response dưới đây dùng **dữ liệu kiểm thử tổng hợp (synthetic test fixture)**, không chứa dữ liệu thật hoặc bí mật.

## 1. Capability & Tương thích ngược

- **Client G4 phát hiện backend hỗ trợ G3 qua cờ capability** (không giả định backend cũ hỗ trợ):
  - `POST /api/agent/pda-manager/v1/sync` (Manager) trả thêm:
    - `shift_v1: true`
    - `shift_codes: ["CA_1", "CA_2", "CA_HC"]`
    - `permission_report_v1: true`
    - `notice_display_v1: true`
  - `POST /api/pda/manager/v1/sync` (Launcher) trả thêm:
    - `shift_v1: true`
    - `permission_report_v1: true`
    - `notice_display_v1: true`
  - Nếu các cờ này vắng mặt/khác `true` (backend cũ), Manager G4 không được hứa đổi Ca thành công và Launcher G4 hoạt động theo chế độ tương thích cũ.
- **Client cũ (Launcher `0.4.20`, Manager `1.0.25`)**:
  - Không bắt buộc gửi `shift_v1` hay `shift_code` khi `borrow`/`offline-borrow`. Backend **không** tự gán Ca mặc định; phiên được ghi ở trạng thái `PENDING_SELECTION` (hoặc `PENDING_SHIFT_VERIFICATION` nếu offline thiếu giờ tin cậy).
  - Thiết bị chưa gửi `permission-report` luôn trả `permission_report.reported = false` (không suy ra đủ quyền).
  - Các trường cũ `summary`, `status`, `loan_rev`, `state_rev`, `notice-ack` (`fallback_notified`, `displayed`, `dismissed`, `revoked_ack`) giữ nguyên ngữ nghĩa.

## 2. Quy tắc Ca & Ngày nghiệp vụ Việt Nam

- **Múi giờ**: `Asia/Ho_Chi_Minh` (UTC+7 cố định, không DST), định dạng `YYYY-MM-DD`.
- **Khóa duy nhất DB**: `(employee_key = lower(canonical_employee_code), business_date)` trong `pdam_employee_shift`. Giữ nguyên số `0` đầu trên `employee_code` chuẩn (ví dụ `"00123"`). Không dùng tên hiển thị, chuỗi thô hoặc `device_key` làm khóa người.
- **Giá trị Ca hợp lệ**:
  - `"CA_1"` (`"Ca 1"`), `"CA_2"` (`"Ca 2"`), `"CA_HC"` (`"Ca HC"`).
- **Revision độc lập**:
  - `shift_revision` tăng riêng trong `pdam_employee_shift` khi đổi Ca.
  - Đổi Ca chỉ tăng `state_rev` của các PDA đang mở phiên thuộc cặp `(employee_key, business_date)` để kích hoạt delta sync & WebSocket notify; **tuyệt đối không tăng `loan_rev`**.
- **Nguồn thời gian thực sự được xác minh (G3B)**:
  - **Đã xác minh độc lập**: chỉ các thao tác online dùng đồng hồ máy chủ (`borrow`, `return-ack`, `force-return`, `force-recall`, `RECALL_LOAN`, `asset/update`).
  - **Chưa có chứng cứ thời gian độc lập**: mọi timestamp do client tự khai trong `offline-borrow` và `offline-journal` (`EXIT`, `HANDOVER`), kể cả khi client gửi `time_trusted: true` hoặc giá trị nằm trong khoảng hợp lý. Device credential chỉ xác thực danh tính máy, không xác thực thời điểm sự kiện offline.
  - **Tách nghĩa ngày xác nhận bởi Manager**: khi Manager xác nhận ngày nghiệp vụ cho phiên offline, backend ghi `business_date_source = "MANAGER_CONFIRMED"` nhưng **giữ `time_verified = 0`** (không xác thực ngược giờ mượn/thoát của client).
- **Phiên qua đêm & nối ngày `D-1`**:
  - Phiên đang mở giữ nguyên `business_date` khi qua `00:00` và `05:00`, không tự đăng xuất.
  - Khi đăng nhập mới có mốc thời gian tin cậy `loginMs` thuộc ngày `D` (giờ VN):
    - Xét **duy nhất lần thoát hợp lệ gần nhất trước hoặc tại `loginMs`** của chính MNV chuẩn trên mọi PDA (`ended_at > 0 AND ended_at <= loginMs AND end_time_verified = 1 ORDER BY ended_at DESC, rowid DESC LIMIT 1`). Không lọc bỏ phiên mới hơn để tìm phiên `D-1` cũ hơn.
    - Nếu tồn tại một phiên thoát offline chưa xác minh (`end_time_verified = 0`) mới hơn mốc thoát đã xác minh gần nhất trước `loginMs`:
      - Khi `loginMs` trong khoảng `00:00`–`< 05:00` giờ VN và giới hạn trên do server ghi nhận (`ended_at`) vẫn cách `loginMs` `< 3_600_000` ms với phiên chưa loại trừ được `D-1`: kết quả chưa thể xác định có nối `D-1` hay sang `D` -> backend **không tự gán `D`**, **không tự nối `D-1`**, trả `business_date: null`, `history_status: "UNVERIFIED_RECENT_EXIT"`, `shift_status: "PENDING_SHIFT_VERIFICATION"` (`"Chờ xác minh Ca"`).
      - Khi `loginMs >= 05:00` hoặc `loginMs - ended_at >= 3_600_000` ms (chắc chắn ngoài cửa sổ 60 phút): dùng ngày `D` bình thường, không kéo trạng thái chờ sang cả ngày và không lùi về phiên `D-1` cũ hơn.
    - Nối ngày `D-1` khi và chỉ khi:
      1. `latestClosed.business_date === previousBusinessDate(D)` (không kéo `D-2`),
      2. Giờ địa phương VN của `loginMs` `< 05:00:00.000`,
      3. `0 <= (loginMs - latestClosed.ended_at) < 3_600_000` (chênh lệch đúng `3_600_000` ms hoặc âm -> ngày `D`).
    - Áp dụng cho cả 3 Ca. Khi nối, dùng Ca hiện hành của `D-1`, không tạo bản ghi Ca cho ngày `D`.

## 3. Danh sách Endpoint & Quyền truy cập

| Route công khai (Worker `service/src/index.ts`) | Method | Auth | Vai trò / Phạm vi |
|---|---|---|---|
| `/api/pda/manager/v1/employee-preview` | `POST` | `x-pda-device-key` + `x-pda-device-token` | PDA đã enroll (chỉ đọc, mở rộng `shift_preview`) |
| `/api/pda/manager/v1/borrow` | `POST` | Device credential | PDA đã enroll (mở rộng `shift_v1`, `shift_code`, `preview_business_date`) |
| `/api/pda/manager/v1/offline-borrow` | `POST` | Device credential | PDA đã enroll (mở rộng `borrowed_at`, `time_trusted`, `shift_code`) |
| `/api/pda/manager/v1/shift-select` | `POST` | Device credential | PDA đã enroll — chọn Ca **lần đầu duy nhất** sau đối soát khi chưa có Ca |
| `/api/pda/manager/v1/permission-report` | `POST` | Device credential | PDA đã enroll — báo cáo quyền/giới hạn/ngoại lệ (chỉ hiển thị) |
| `/api/pda/manager/v1/notice-ack` | `POST` | Device credential | PDA đã enroll — bổ sung stage `"deferred"` + `reason`/`surface` |
| `/api/pda/manager/v1/sync` | `POST` | Device credential | PDA đã enroll — nhận `shift_*`, hỗ trợ gửi kèm `permission_report_v1` |
| `/api/agent/pda-manager/v1/shift-preview` | `POST` | `Authorization: Bearer <64-hex>` | `ADMIN`, `PICKPACK_ADMIN`, `ROOT` (không OTP mới) |
| `/api/agent/pda-manager/v1/shift-change` | `POST` | `Authorization: Bearer <64-hex>` | `ADMIN`, `PICKPACK_ADMIN`, `ROOT` (không OTP mới) |
| `/api/agent/pda-manager/v1/sync` | `POST` | `Authorization: Bearer <64-hex>` | `ADMIN`, `PICKPACK_ADMIN`, `ROOT` — trả `shift_*`, `permission_report` |
| `/api/agent/pda-manager/v1/notice-list` / `notice-status` / `notice-revoke` | `POST` | `Authorization: Bearer <64-hex>` | `ADMIN`, `PICKPACK_ADMIN`, `ROOT` — trả `display_status`, `display_reason`, `display_surface`, `display_summary` |

## 4. Chi tiết từng luồng cho G4

### 4.1. Preview & Mượn online (`employee-preview` -> `borrow`)

- **Request `employee-preview` (fixture):**
```json
{ "employee_code": "00123", "shift_v1": true }
```
- **Response `200` (fixture):**
```json
{
  "employee": { "employee_code": "00123", "display_name": "Nguyen Van A", "contractor_name": "SUPRA", "role": "PICKER", "session_link_allowed": true },
  "shift_preview": {
    "business_date": "2026-12-28",
    "continued_from_previous_day": false,
    "shift_code": null,
    "shift_label": null,
    "shift_revision": 0,
    "selection_required": true,
    "allowed_shifts": ["CA_1", "CA_2", "CA_HC"],
    "server_now_ms": 1798419600000,
    "timezone": "Asia/Ho_Chi_Minh"
  }
}
```
- **Response `200` khi cần chờ xác minh do lần thoát offline chưa xác minh trong cửa sổ nối Ca (`00:00`–`< 05:00`, fixture):**
```json
{
  "employee": { "employee_code": "00123", "display_name": "Nguyen Van A", "contractor_name": "SUPRA", "role": "PICKER", "session_link_allowed": true },
  "shift_preview": {
    "business_date": null,
    "continued_from_previous_day": false,
    "history_status": "UNVERIFIED_RECENT_EXIT",
    "shift_code": null,
    "shift_label": null,
    "shift_revision": 0,
    "selection_required": false,
    "shift_status": "PENDING_SHIFT_VERIFICATION",
    "shift_status_label": "Chờ xác minh Ca",
    "shift_can_select": false,
    "shift_needs_manager_resolution": true,
    "allowed_shifts": ["CA_1", "CA_2", "CA_HC"],
    "server_now_ms": 1798477800000,
    "timezone": "Asia/Ho_Chi_Minh"
  }
}
```
  - **Hướng dẫn G4**: khi `shift_status === "PENDING_SHIFT_VERIFICATION"` (`business_date === null`, `selection_required === false`), Launcher ẩn bước chọn Ca, **không** gửi `preview_business_date: null` như một ngày hợp lệ, vẫn cho phép gọi `borrow` bình thường (không cần `shift_code`), và hiển thị trạng thái `"Chờ xác minh Ca"` cho đến khi Manager xác nhận qua `shift-preview(resolve_business_date)` -> `shift-change`.
  - Ở `borrow`, server tự tính lại trạng thái độc lập: nếu đang cần chờ xác minh thì vẫn cho mượn thành công, giữ `started_at` thật từ đồng hồ server, lưu `business_date = ""`, `business_date_source = "UNVERIFIED"`, `shift_status = "PENDING_SHIFT_VERIFICATION"`, không trả `SHIFT_REQUIRED`/`SHIFT_BUSINESS_DATE_CHANGED`, không tạo hoặc ghi đè `pdam_employee_shift`.
- **Request `borrow` (fixture):**
```json
{
  "employee_code": "00123",
  "expected_revision": 0,
  "shift_v1": true,
  "shift_code": "CA_1",
  "preview_business_date": "2026-12-28"
}
```
- **Mã lỗi chuyên biệt:**
  - `400 INVALID_SHIFT_CODE` / `INVALID_BUSINESS_DATE`
  - `409 SHIFT_REQUIRED`: `shift_v1=true`, chưa có Ca, client không gửi `shift_code` (trả kèm `business_date`, `allowed_shifts`).
  - `409 SHIFT_BUSINESS_DATE_CHANGED`: ngày nghiệp vụ đổi giữa lúc preview và submit (trả kèm `current_business_date`, `existing_shift`).
  - `409 SHIFT_ALREADY_ASSIGNED`: máy khác hoặc Manager đã gán Ca khác (trả kèm `business_date`, `shift_code`, `shift_label`, `shift_revision`); không tạo loan, không ghi đè.

### 4.2. Mượn offline, đối soát & chọn lần đầu (`offline-borrow` -> `shift-select`)

- `offline-borrow` và `offline-journal` (`EXIT`, `HANDOVER`) luôn giữ nguyên luồng mượn/trả/replay hợp lệ, **không từ chối** chỉ vì thiếu Ca hoặc thiếu giờ xác minh.
- **Giới hạn hiện tại cho G4 (G3B)**: backend chưa có cơ chế chứng thực thời gian offline độc lập, nên mọi sự kiện offline (`offline-borrow`, `offline-journal` `EXIT`/`HANDOVER`) mặc định ở trạng thái chưa xác minh thời điểm (`time_verified = 0`, `business_date_source = "UNVERIFIED"`, `shift_status = "PENDING_SHIFT_VERIFICATION"`, `shift_status_label = "Chờ xác minh Ca"`, `shift_business_date = null`, `shift_can_select = false`). Backend **không** tạo Ca từ `shift_code`/`next_shift_code` của payload offline, kể cả khi client gửi `time_trusted: true`. G4 không được hứa tự xác minh Ca offline khi chưa có chứng cứ từ server.
- **`POST /api/pda/manager/v1/shift-select` (fixture):**
```json
{ "session": "sess-online-legacy-01", "shift_code": "CA_2", "expected_business_date": "2026-12-28" }
```
  - Chỉ thành công khi phiên còn mở, có `time_verified = 1` (ví dụ phiên online của client cũ chưa chọn Ca), và chưa có Ca.
  - Nếu đã có Ca -> `409 SHIFT_ALREADY_ASSIGNED` (Launcher chỉ đọc sau khi có Ca).
  - Nếu phiên offline chưa xác minh giờ -> `409 SHIFT_TIME_UNVERIFIED` (chuyển Manager xử lý theo mục 4.3).

### 4.3. Manager đổi Ca đơn / hàng loạt & xác nhận ngày (`shift-preview` -> `shift-change`)

- **Bắt buộc quy trình 2 bước `shift-preview` -> `shift-change`** cho cả đổi đơn, đổi hàng loạt và xác nhận ngày máy offline. Server **từ chối** gửi trực tiếp `device_keys` sang `shift-change` (`400 SHIFT_PREVIEW_REQUIRED`).
- **Request `shift-preview` (fixture — đổi thường hoặc thêm `resolve_business_date` khi có máy chờ xác minh):**
```json
{
  "client_id": "11111111-1111-4111-8111-111111111111",
  "device_keys": ["aaaa...64hex", "cccc...64hex"],
  "resolve_business_date": "2026-12-28"
}
```
- **Response `200` (fixture):** trả `summary`, `groups[]` (mỗi nhóm có `employee_code`, `business_date`, `current_shift_code`, `current_shift_revision`, `selected_device_keys`, `extra_device_keys`, `all_device_keys`, `selected_sessions`, `all_sessions`, `unresolved_device_keys`, `unresolved_sessions`), `unresolved_time_devices[]`, `skipped[]`.
- **Request `shift-change` (mọi trường `idempotency_key`, `groups[]`, `expected_shift_revision`, `expected_device_keys`, `expected_sessions` đều BẮT BUỘC):**
```json
{
  "client_id": "11111111-1111-4111-8111-111111111111",
  "shift_code": "CA_2",
  "groups": [
    {
      "employee_code": "00123",
      "business_date": "2026-12-28",
      "expected_shift_revision": 1,
      "expected_device_keys": ["aaaa...64hex", "bbbb...64hex", "cccc...64hex"],
      "expected_sessions": {
        "aaaa...64hex": "sess-1",
        "bbbb...64hex": "sess-2",
        "cccc...64hex": "offline:3000000000000003"
      },
      "resolve_device_keys": ["cccc...64hex"]
    }
  ],
  "reason": "Dieu chuyen ca va xac nhan ngay may offline",
  "idempotency_key": "idem-shift-batch-1"
}
```
- **Ràng buộc & bảo toàn nguyên tử:**
  - Mọi nhóm được kiểm tra cấu trúc trước khi ghi bất kỳ dòng nào; lỗi cấu trúc ở nhóm cuối trả `400` (`IDEMPOTENCY_KEY_REQUIRED`, `SHIFT_PREVIEW_REQUIRED`, `EXPECTED_SHIFT_REVISION_REQUIRED`, `EXPECTED_DEVICE_KEYS_REQUIRED`, `EXPECTED_SESSIONS_REQUIRED`, `EXPECTED_SESSIONS_MISMATCH`, `INVALID_RESOLVE_DEVICE_KEYS`, `DUPLICATE_SHIFT_GROUP`, `DUPLICATE_DEVICE_IN_SHIFT_GROUPS`) và **không ghi một phần**.
  - Kiểm tra `idempotency_key` trước khi so revision live: retry cùng actor/key/payload trả `200` với `idempotent_replay: true` không tăng revision/audit; cùng key khác payload trả `409 IDEMPOTENCY_CONFLICT`.
  - Khi gán máy `resolve_device_keys` vào nhóm đã có cùng `shift_code`: liên kết phiên với `business_date_source = "MANAGER_CONFIRMED"`, `time_verified = 0`, cập nhật `state_rev` để sync, **không tăng giả `shift_revision`** (`shift_revision_unchanged: true`).
  - **Lý do skip riêng từng nhóm (nhóm hợp lệ khác trong batch vẫn áp dụng):** `SHIFT_REVISION_CONFLICT`, `DEVICE_SESSION_CHANGED`, `GROUP_MEMBERSHIP_CHANGED`, `DEVICE_NOT_ELIGIBLE`, `UNRESOLVED_DEVICE_ALREADY_RESOLVED`, `NO_ACTIVE_SESSION`.

### 4.4. Báo cáo quyền & ngoại lệ (`permission-report` / `sync.permission_report_v1`)

- Khớp trực tiếp `PermissionChecklist.statusSummaryJson` + `DeviceSettingsEnforcer.exceptionsJson` từ Launcher G2:
  - `mode`: `"DEVICE_OWNER" | "STANDARD"`
  - `missing_badge_count`: integer `0..30`
  - `notice_last_reason`: `/^[a-z0-9_]{0,64}$/`
  - `items[]` (tối đa 30 mục, không trùng `key`): `{ key, category, granted, badge, reason, control_level? }`
    - `category`: `"RUNTIME" | "SPECIAL_ACCESS" | "POLICY_MANAGED" | "OS_OR_ROM_LIMITED" | "HARDWARE_ABSENT"`
    - `control_level` (tùy chọn): `"PREVENTED_BY_POLICY" | "RESTORE_AFTER_CHANGE" | "MISSING_PERMISSION" | "ROM_OR_API_LIMITED" | "UNSUPPORTED_HARDWARE" | "EXCEPTION_ALLOWED" | "LEASE_PAUSED" | "OK"`
  - `exceptions` (tùy chọn): `{ ringer: "NORMAL"|"VIBRATE"|"SILENT", volumes: { RING|NOTIFICATION|ALARM|MUSIC: 0..100 }, toggles: { BLUETOOTH|DND|FLASHLIGHT|AUTO_ROTATE|BATTERY_SAVER|AIRPLANE_MODE: boolean } }`
  - Giới hạn kích thước JSON: `<= 8192` byte. Sai kiểu/enum/quá giới hạn -> `400 INVALID_PERMISSION_REPORT` hoặc `400 PERMISSION_REPORT_TOO_LARGE`.
- **Chỉ phục vụ hiển thị**: không cấp quyền, không đổi policy, không xác thực OTP.
- **Chống ghi thừa**: trùng hash nội dung đã chuẩn hóa -> trả `{ ok: true, changed: false, report_revision }`, không ghi DB, không tăng `state_rev`.

### 4.5. Trạng thái hiển thị tin Manager (`notice-ack` + `notice-list`/`notice-status`)

- **Khi nào Launcher G4 gửi tín hiệu & retry:**
  1. Khi nhận tin qua `device/sync` (`sent_at > 0`) nhưng `NoticeInbox.decideSurface(...)` trả `DEFERRED_NO_PERMISSION` hoặc `SUPPRESSED_LOCK_OR_MAINTENANCE`: gửi `notice-ack` với `stage: "deferred"`, `reason` (ví dụ `overlay_permission_missing`, `locked`, `maintenance`), `surface`. Retry theo backoff khi lỗi mạng; idempotent khi gửi lại cùng `reason`/`surface`.
  2. Khi box thực sự hiển thị lên màn hình (`IN_APP_DIALOG` hoặc `OVERLAY`): gửi `stage: "displayed"`, `surface`, `reason`. Không bao giờ tự gửi `dismissed`.
  3. Chỉ khi người dùng bấm nút **Đã đọc**: gửi `stage: "dismissed"`. Nếu chưa từng `displayed` (hoặc legacy `fallback_notified`) -> `409 NOTICE_NOT_DISPLAYED`.
- **Tính đơn điệu (không lùi trạng thái / không hồi sinh):**
  - `deferred` sau `displayed` -> trả `200 { status: "displayed", display_status: "DISPLAYED" }`.
  - `deferred`/`displayed` sau `dismissed` -> trả `200 { status: "dismissed", display_status: "DISMISSED" }`.
  - `deferred` sau `revoked` -> trả `200 { status: "revoked", revoked: true }`.
  - `deferred` sau hết hạn -> `409 NOTICE_EXPIRED`.
- **Enum `display_status` trên từng target ở Manager (`notice-list`, `notice-status`, `notice-revoke`):**
  - `"QUEUED_UNSENT"`, `"DELIVERED_UNREPORTED"`, `"DEFERRED_BLOCKED"`, `"FALLBACK_NOTIFIED"`, `"DISPLAYED"`, `"DISMISSED"`, `"REVOKED_PENDING"`, `"REVOKED_CONFIRMED"`, `"EXPIRED"`.
