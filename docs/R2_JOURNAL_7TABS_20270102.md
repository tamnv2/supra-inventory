# Nhật ký R2 làm nguồn chung — 7 tab (2027-01-02)

Trạng thái: CODE READY, LOCAL VERIFIED. Không phải RELEASE/FIELD/OWNER PASS.

## Nguyên nhân đã xác minh từ mã nguồn

Trong `renderLogs()` bản 3.3.23, khối cuối là `${auditActive ? <audit> : <logs-layout>}`.
Vì `logView === "R2"` vẫn cho `auditActive === false`, nhánh `logs-layout` cũ (khung "Log Web gần đây"
bên trái và khung "Tóm tắt nhật ký" rỗng bên phải) vẫn render **chồng lên** khung R2.
Đó là đúng hiện tượng Owner báo: chọn "Kho R2 riêng" vẫn còn danh sách Web bên trái, khung tóm tắt trống,
khoảng trắng lớn. Không phải CSS, không phải cache, không phải response về trễ.

## Thay đổi

- Nhóm tab cũ (Log Web / Log Android / Kho R2 riêng / Lịch sử thao tác) thay bằng đúng 7 tab theo thứ tự:
  Log web inventory R2, Log apk báo hàng R2, Log apk launcher R2, Log exe Agent báo hàng R2,
  Log exe Manager PDA R2, Log thao tác, Quyền AI đọc log.
- 5 tab nguồn dùng chung một đường đọc R2 (`/api/root/r2-logs`), tab là bộ lọc nguồn ở server.
- Nhánh legacy `logs-layout`/`renderRuntimeLogSummary` không còn render trong route Nhật ký.
- Ba kiểu chọn ngày cho 6 tab dữ liệu: Một ngày / Khoảng ngày / Tất cả, mặc định hôm nay,
  biên ngày là 00:00–24:00 Asia/Ho_Chi_Minh (không phải mốc ca 05:00).
- Một nút tải cho mỗi tab: chia cửa sổ 31 ngày, phân trang cursor đến hết, đối chiếu số bản ghi và byte
  từng cửa sổ với manifest, gộp mọi phần vào một ZIP kèm manifest.json/summary.json và SHA-256 từng bản ghi.
  Cửa sổ vượt 2.000 bản ghi được báo THIẾU, không cắt im lặng.
- `web/src/journal-range.ts`: toán ngày/cửa sổ tách riêng để kiểm thử được.

## Thay đổi quyền cần Owner xác nhận

`validateRootR2Capability` và `POST /api/root/r2-logs/capability` trước đây chỉ cho ROOT.
Nay cho ADMIN + ROOT, đúng bằng quyền đang có của `/api/admin/logs` (ADMIN, ROOT),
để 6 tab giữ nguyên phạm vi người xem như trước và không mở log cho role mới.
ROOT vẫn phải là ROOT thật (`base_role === "ROOT"`). Migration và scope `r2-logs:migrate` vẫn ROOT-only.

## Kiểm chứng local

- `web`: `tsc --noEmit` PASS, `vite build` PASS (148 module).
- `service`: `tsc --noEmit` PASS.
- `tests/r2-journal-7tabs.test.mjs` (mới): 4/4 PASS — biên ngày VN, độc lập timezone máy,
  cửa sổ liền mạch không hở/không chồng, đúng 31 ngày = 1 cửa sổ, +1ms = 2 cửa sổ, và thứ tự 7 tab.
- Toàn bộ `tests/*.test.mjs`: 0 lỗi mới so với base `b416607e` (base 79 lỗi tồn tại, nhánh 64).

## Còn thiếu

- Tab 7 "Quyền AI đọc log" mới là khung UI; chưa có API cấp/thu hồi khóa, chưa có credential một chiều,
  chưa có tools/r2-log-readonly.ps1 cập nhật. Không có khóa nào được cấp.
- Giờ nghỉ 00:00–05:00 (mục 3), xử lý HTTP 429 (mục 5), Manager 4 giờ (mục 2) chưa nằm trong thay đổi này.
- Không có ảnh UI chụp bằng dữ liệu giả: máy này không có công cụ trình duyệt headless.

## Rủi ro

- `WEB` phân biệt Trình duyệt / Worker checkpoint bằng nhãn đọc từ `device_alias` chứa `inventory-worker`;
  bản ghi thiếu metadata hiển thị "Không rõ nguồn", không suy đoán từ nội dung.
- Danh sách trên màn hình phân trang trong cửa sổ mới nhất; nút tải mới phủ toàn bộ cửa sổ.
