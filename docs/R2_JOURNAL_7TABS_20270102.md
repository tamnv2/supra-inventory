# Nhật ký R2 làm nguồn chung — 7 tab (2027-01-02, bổ sung)

Trạng thái: CODE READY, LOCAL VERIFIED. Không phải RELEASE/FIELD/OWNER PASS.
PR #1112. Base main `b416607e47660765b688fd01add67aed475eab37`.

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
- **Danh sách duyệt hết phạm vi đã chọn** (bản trước chỉ duyệt trong cửa sổ 31 ngày mới nhất):
  `journalPageWindows` xếp cửa sổ mới nhất trước, `journalLoadPage` tự đi qua cửa sổ rỗng nên bản ghi
  trước/sau cửa sổ rỗng vẫn tới được; `journalNextPage` nối cursor trong cửa sổ rồi mới sang cửa sổ kế.
- **ZIP lấy đủ thay vì báo thiếu**: một lần xuất bị chặn ở 2.000 bản ghi / 10 MB / offset cursor 2.000,
  nên cửa sổ vượt hạn mức được chia đôi bằng `journalHalveWindow` và xuất từng phần; chỉ cửa sổ không
  chia nhỏ hơn được (≤ 1 giờ) mới ghi THIẾU kèm số bản ghi/byte. Đối chiếu số bản ghi, byte và SHA-256
  từng bản ghi với manifest; `listJournalWindow` trả `complete: false` khi cursor bị chặn ở trần offset.
- `web/src/journal-range.ts`: toán ngày/cửa sổ/phân trang tách riêng để kiểm thử được.
- `web/src/api.ts`, `service/src/index.ts`, `service/src/runtime-logs-core.ts`, `service/src/r2-ai-grant.ts`,
  `tools/r2-log-readonly.ps1`, `tests/r2-journal-paging.test.mjs`, `tests/r2-ai-grant.test.mjs`.

## Quyền — giữ baseline ROOT

- `validateRootR2Capability` và `POST /api/root/r2-logs/capability` trở lại **ROOT thật**: role `ROOT` và
  `base_role === "ROOT"`. Bản head trước đã nới sang `["ADMIN","ROOT"]`; Owner chưa chấp thuận mở rộng đó,
  nên đã khôi phục đúng baseline. `/api/admin/logs` giữ nguyên quyền ADMIN+ROOT hiện có và **không** là căn cứ
  để mở kho R2.
- UI chỉ hiện 5 tab nguồn R2 và tab AI cho ROOT thật; role khác chỉ thấy tab "Log thao tác" đúng quyền audit cũ.
- AI đọc log đi qua cơ chế cấp riêng (mục 4), không dùng capability phiên Web ROOT.

## Quyền AI đọc log (mục 4)

- Bảng mới `r2_log_ai_grant` (CREATE TABLE IF NOT EXISTS, không đổi schema_version): mỗi dòng là một agent AI,
  chỉ lưu **SHA-256 một chiều** của khóa, kèm nguồn, khoảng dữ liệu, hạn dùng, hạn mức bản ghi, hạn mức tải,
  `last_used_at`, `use_count`, `revoked_at`, `rotated_at`.
- API ROOT: `POST /api/root/r2-logs/ai-grant` (trả khóa **một lần**), `GET /api/root/r2-logs/ai-grants`,
  `POST /api/root/r2-logs/ai-grant/{id}/revoke`, `POST /api/root/r2-logs/ai-grant/{id}/rotate`.
- API AI: `GET /api/ai/r2-logs`, `GET /api/ai/r2-logs/{id}`, `POST /api/ai/r2-logs/export`,
  `GET /api/ai/r2-logs/export/{id}[/chunk/{n}]` — xác thực bằng header `x-supra-ai-log-token`, không dùng phiên ROOT.
- Chặn ở server (`service/src/r2-ai-grant.ts`): nguồn ngoài phạm vi, cửa sổ ngoài phạm vi, cửa sổ > 31 ngày,
  vượt hạn mức bản ghi (cộng dồn), vượt hạn mức tải, grant hết hạn/thu hồi. Đổi ID không đọc chéo: ID ngoài
  phạm vi trả 404 như ID không tồn tại. Thu hồi/thay khóa cũng thu hồi mọi bản xuất đã tạo.
- Không cấp quyền ghi/xóa/migration/OTA/quản trị, không trả `object_key`, không tạo link công khai.
- CLI `tools/r2-log-readonly.ps1`: thêm `-UseAiGrant`, đọc khóa từ biến môi trường `SUPRA_AI_LOG_TOKEN`
  (hoặc nhập kín bằng `Read-Host -AsSecureString`), **không** nhận khóa qua tham số dòng lệnh.

## Kiểm chứng local

- `web`: `tsc --noEmit` PASS, `vite build` PASS.
- `service`: `tsc --noEmit` PASS.
- `tests/r2-journal-paging.test.mjs` (mới) 7/7: cửa sổ mới nhất trước và liền mạch, cursor/next/stop,
  duyệt qua cửa sổ rỗng không mất/không trùng bản ghi, dừng đúng khi tất cả rỗng, chia đôi liền mạch,
  sàn chia 1 giờ, và kế hoạch chia 5.000 bản ghi thành các phần ≤ 2.000.
- `tests/r2-ai-grant.test.mjs` (mới) 7/7: chuẩn hoá grant, từ chối nguồn rỗng/trùng/lạ, hạn > 30 ngày,
  hết hạn, trạng thái REVOKED/EXPIRED/ACTIVE, cắt đúng cửa sổ, chặn nguồn ngoài phạm vi, hạn mức cộng dồn,
  record ngoài phạm vi, và dạng public không lộ hash khóa/bucket key.
- `tests/r2-log-readonly.test.mjs`, `tests/r2-journal-7tabs.test.mjs`, `tests/r2-log-export-zip.test.mjs`,
  `tests/d167-web-layout.test.mjs`, `tests/d173-e032-ui-code-only.test.mjs`, `tests/d173-e036-unified-presentation.test.mjs`: PASS.

## Còn thiếu / chưa kiểm

- Chưa có ảnh UI hai kích thước: máy này không có trình duyệt headless nên không chụp được; đã kiểm bằng
  `tsc`, `vite build` và test hành vi của module thuần, không bằng test dò chuỗi thay thế giao diện.
- Chưa thử được grant AI thật trên Beta: không tạo khóa thật khi kiểm thử và chưa có phiên ROOT live.
- Giờ nghỉ 00:00–05:00 (mục 3), xử lý HTTP 429 (mục 5), Manager 4 giờ (mục 2) không nằm trong thay đổi này.
- `tests/d173-e034-release-gate.test.mjs:53` đỏ **giống hệt trên base `b416607e`** (đã chạy lại trên worktree
  main): không phải hồi quy của PR này, và không sửa gate lịch sử ngoài phạm vi.

## Rủi ro

- `WEB` phân biệt Trình duyệt / Worker checkpoint bằng nhãn đọc từ `device_alias` chứa `inventory-worker`;
  bản ghi thiếu metadata hiển thị "Không rõ nguồn", không suy đoán từ nội dung.
- Chia cửa sổ để xuất làm tăng số lần gọi API khi một khoảng có rất nhiều log; đã giới hạn độ sâu 12 và sàn 1 giờ.
- Grant AI là quyền đọc dữ liệu log đã che; nếu ROOT cấp sai phạm vi thì phải thu hồi — thu hồi có hiệu lực ngay,
  kể cả với bản xuất đã tạo.