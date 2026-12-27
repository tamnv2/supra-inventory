# PACK 6 • G3 • Hợp đồng Backend PDA: Ca, Báo cáo quyền & Trạng thái hiển thị tin

> Tài liệu đặc tả bổ sung cho `contracts/pda-v21` (không chỉnh sửa các fixture/schema đã ghim trong `contracts/pda-pda-v21` / `contracts/pda-v21/` để tránh lệch mirror giữa `supra-inventory` và `supra-pda-launcher`).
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
- **Phiên qua đêm & nối ngày `D-1`**:
  - Phiên đang mở giữ nguyên `business_date` khi qua `00:00` và `05:00`, không tự đăng xuất.
  - Khi đăng nhập mới có mốc thời gian tin cậy `loginMs` thuộc ngày `D` (giờ VN):
    - Xét **duy nhất lần thoát hợp lệ gần nhất** của chính MNV chuẩn trên mọi PDA (`ended_at > 0 AND end_time_verified = 1 ORDER BY ended_at DESC LIMIT 1`). Không lọc bỏ phiên mới hơn để tìm phiên `D-1` cũ hơn.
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

- `offline-borrow` không bao giờ từ chối chỉ vì thiếu Ca hoặc thiếu giờ tin cậy:
  - `time_trusted: true` và `borrowed_at` hợp lệ -> server tính ngày theo `borrowed_at` (không dùng giờ nhận). Nếu đã có Ca -> gắn Ca hiện có (không ghi đè quyết định Manager); nếu chưa có Ca và không gửi `shift_code` -> `shift_status: "PENDING_SELECTION"`, `shift_can_select: true`.
  - `time_trusted !== true` hoặc `borrowed_at` không hợp lệ -> `shift_status: "PENDING_SHIFT_VERIFICATION"`, `shift_status_label: "Chờ xác minh Ca"`, `shift_business_date: null`, `shift_needs_manager_resolution: true`.
- **`POST /api/pda/manager/v1/shift-select` (fixture):**
```json
{ "session": "offline:1000000000000002", "shift_code": "CA_2", "expected_business_date": "2026-12-27" }
```
  - Chỉ thành công khi phiên còn mở, `time_verified = 1`, và chưa có Ca.
  - Nếu đã có Ca -> `409 SHIFT_ALREADY_ASSIGNED` (Launcher chỉ đọc sau khi có Ca).
  - Nếu phiên chưa xác minh giờ -> `409 SHIFT_TIME_UNVERIFIED` (chuyển Manager xử lý).

### 4.3. Manager đổi Ca đơn / hàng loạt (`shift-preview` -> `shift-change`)

- **Request `shift-preview` (fixture):**
```json
{ "client_id": "11111111-1111-4111-8111-111111111111", "device_keys": ["aaaa...64hex", "cccc...64hex"] }
```
- **Response `200` (fixture):** trả `summary` (`selected_device_count`, `group_count`, `affected_employee_count`, `total_affected_device_count`, `extra_affected_device_count`, `unresolved_time_count`, `skipped_count`), `groups[]` (mỗi nhóm có `employee_code`, `business_date`, `current_shift_code`, `current_shift_revision`, `selected_device_keys`, `extra_device_keys`, `all_device_keys`, `selected_sessions`, `all_sessions`), `unresolved_time_devices[]`, `skipped[]`.
- **Request `shift-change` (chế độ `groups` ghim revision/session — khuyến nghị cho G4):**
```json
{
  "client_id": "11111111-1111-4111-8111-111111111111",
  "shift_code": "CA_2",
  "groups": [
    {
      "employee_code": "00123",
      "business_date": "2026-12-28",
      "expected_shift_revision": 1,
      "expected_sessions": { "aaaa...64hex": "sess-1", "bbbb...64hex": "sess-2" }
    }
  ],
  "reason": "Dieu chuyen ca",
  "idempotency_key": "idem-shift-batch-1"
}
```
- **Chế độ xử lý máy offline chưa xác minh giờ:** gửi `device_keys` + `resolve_business_date: "YYYY-MM-DD"` + `shift_code`.
- **Idempotency & No-op:** trùng `idempotency_key` + cùng payload -> `200` với `idempotent_replay: true`, không tăng `shift_revision`/audit; khác payload -> `409 IDEMPOTENCY_CONFLICT`. Ca mới trùng Ca cũ -> nằm trong `noop_groups`, không tăng revision/audit.
- **Lý do skip theo nhóm:** `SHIFT_REVISION_CONFLICT`, `DEVICE_SESSION_CHANGED`, `GROUP_MEMBERSHIP_CHANGED`, `NO_ACTIVE_SESSION`, `SHIFT_BUSINESS_DATE_UNVERIFIED`.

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
