# Nhật ký R2 làm nguồn chung — 7 tab (2027-01-02, bổ sung)

Trạng thái GĐ1: D1/D2 PASS, BETA LIVE `dd7f8c88`; D3 OWNER_PENDING (chờ nghiệm thu ROOT trên Beta). Không phải FIELD/OWNER PASS.
Nhánh GĐ1: `feat/gd1-journal-web-zip-ai-20270102`; base `bf27d2e822c4a58be63122ea24a43fb31cbf025d`; PR #1120 merged `dd7f8c88be9b462c3ad9cfccef594ae3957db8ac`; deploy Beta run `53263591054` (success).
Lịch sử: PR #1112 (base `b416607e47660765b688fd01add67aed475eab37`) đã merge và Beta `3f5d79aa`; phần dưới là lịch sử PR đó, bổ sung bởi GĐ1.
Base GĐ1 đã gồm các PR R3 #1116–#1118; GĐ1 chỉ thay đổi phần nhật ký/ZIP/AI, không xử lý 429/giờ nghỉ/lịch gửi/usage/Manager.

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

## Cập nhật GĐ1 (02/01/2027)

- Phạm vi: Web/API/CLI nhật ký, ZIP, AI; không xử lý 429/giờ nghỉ/lịch gửi/usage/Manager/GĐ2, không đổi role/policy/nghiệp vụ.
- Worker AI export: grant nhỏ hơn một trang không còn bị 403 oan; mỗi trang chỉ xin phần hạn mức còn lại; hết hạn mức trả 403 `AI_GRANT_BUDGET_EXHAUSTED`.
- Audit API: nhận `from`/`to` và cursor ổn định `k1` theo `(created_at, audit_id)`; bỏ trần 366 ngày ở server; quyền audit hiện có không đổi. ZIP audit dùng đúng quyền audit, không mở quyền R2.
- Web: sửa lỗi khóa AI một lần bị mất sau khi dismiss; hoàn thiện nút tải toàn bộ ZIP cho R2/audit; khóa snapshot view/filter/date và chặn response cũ; giữ 7 tab đúng thứ tự, AI chỉ ROOT.
- CLI: `-Cursor`, `-AllPages`, `-MaxPages`; dừng khi cursor lặp/hết budget; export ROOT thiếu trả `complete=false`/`next_cursor` và yêu cầu chạy tiếp; UTF-8 không BOM tương thích PowerShell 5.1; không đưa khóa AI vào URL/argv.
- Test hồi quy: cập nhật `tests/r2-log-export-zip.test.mjs` và `tests/r3-journal-snapshot-guard.test.mjs` theo hợp đồng frozen-view/continuation; không hạ gate. Local: nhóm journal 53/53; service 26 pass/0 fail (Worker file tự skip khi thiếu cờ) và Worker lifecycle 4/4 với `--experimental-transform-types`; A 193/193, B 192/192, C 88/88 theo bộ bằng chứng ngoài repo.
- D1/D2 PASS: PR #1120 merged `dd7f8c88`; required `authority`/`continuity` và các job GĐ1 liên quan (`web-service`, `log-only-source`, `scope-and-types`, `check`, `source-only`, `source-contract`, ...) xanh; các job không bắt buộc tồn đọng như trước, không phải hồi quy GĐ1.
- Deploy run `53263591054` success; readback `/health` `source_commit = dd7f8c88`, bundle `index-BMIEBTtF.js` có `/api/root/r2-logs/bounds`, `next_cursor` và ghi chú ZIP audit; `/api/ai/r2-logs`, `/api/root/r2-logs/ai-grants`, `/api/root/r2-logs/bounds` trả 401 khi không có xác thực.
- D3 OWNER_PENDING: chưa có phiên ROOT Beta thật; không tạo khóa AI thật trong kiểm thử. Owner cần mở Beta bằng ROOT, kiểm 7 tab ở `1366×768` và `390×844`, ZIP 6 tab (thiếu/thừa/trùng/sai hash = 0) và AI/CLI; nếu không có phiên ROOT thì D3 tiếp tục OWNER_PENDING.

## Còn thiếu / chưa kiểm (GĐ1)

- Chưa có phiên ROOT live trên Beta để nghiệm thu 7 tab × 2 kích thước và ZIP 6 tab bằng dữ liệu thật. Ảnh local A/B/C có trong evidence ngoài repo, không phải bằng chứng Beta. D3 sẽ chỉ chuyển PASS sau biên bản nghiệm thu ROOT thật.
- Chưa tạo khóa AI thật trên Beta; D3 chờ Owner ROOT. Không tạo khóa thật trong kiểm thử.
- 429, giờ nghỉ 00:00–05:00, lịch gửi, usage, Manager và GĐ2 không thuộc GĐ1; không sửa trong GĐ1.
- `tests/d173-e034-release-gate.test.mjs:53` đỏ giống hệt trên base `bf27d2e` (đã chạy lại trên worktree sạch): không phải hồi quy của GĐ1; không sửa gate lịch sử.

## Rủi ro

- `WEB` phân biệt Trình duyệt / Worker checkpoint bằng nhãn đọc từ `device_alias` chứa `inventory-worker`;
  bản ghi thiếu metadata hiển thị "Không rõ nguồn", không suy đoán từ nội dung.
- Chia cửa sổ để xuất làm tăng số lần gọi API khi một khoảng có rất nhiều log; đã giới hạn độ sâu 12 và sàn 1 giờ.
- Grant AI là quyền đọc dữ liệu log đã che; nếu ROOT cấp sai phạm vi thì phải thu hồi — thu hồi có hiệu lực ngay,
  kể cả với bản xuất đã tạo.
- Grant AI nhỏ hơn một trang có thể trả 403 khi hết hạn mức; đây là hành vi fail-closed. CLI phân biệt
  `budget_exhausted` với lỗi mạng và không tự nới hạn mức.
