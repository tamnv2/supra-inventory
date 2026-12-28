# D172 — Ghi nhận hàng rớt OB × PP1291

Status: D172 Owner-approved isolated app/backend. Signed OBPP v2 + existing Worker E012 previously deployed; E014 PR #676 23/23 CI PASS, protected main merge 35c3dcbc and signed obpp1291-v3 tag observed; live asset/channel and FIELD/OWNER PASS still require proof.

## QR and fields
- Format: STORE|DO|SO|PACKAGE|AREA|INDEX/TOTAL, 6 nonblank parts; index and total positive integers, index <= total.
- Sample 2BPB|7083772047|SOWINSAJREM3B84|PB1261009080B99.004|CX1.10.1|1/4 -> store 2BPB, DO 7083772047, ordinal 1, total 4.
- Save raw original QR, store uppercase, DO string of digits (preserve leading zeros), total integer, selected active location uppercase, timestamp from trusted server in VN timezone.
- Keyboard-wedge/PDA scanner Enter parses only; submit is an explicit Save to avoid accidental inserts.

## Roles & sessions
- Allowed real/current roles ADMIN, PICKPACK_ADMIN, ROOT; deny PICKER/REPORTER, anonymous, revoked, kicked, disabled and stale-role sessions.
- Authenticate via separate OBPP1291 session namespace; do not call existing Web/Android login that increments shared interactive generation. Independent logout.
- App never writes GSheet directly. All endpoints verify Firebase-linked server authority and OBPP session on each request. No secrets/Sheet ID/SA JSON in APK or public repo.

## Client
- Android app cd.cc.supra.obpp1291, separate Gradle module and signing/update. Tabs Nghiệp vụ and Danh sách vị trí.
- CRUD operations for scan records and locations; form supports manual correction with server validation and optimistic expected_revision. Location deletion archives, preserving history.
- Long press scan history shows Edit / Delete; deletion is a tombstone, not physical erasure. List status distinguishes backend saved and Sheet sync pending/confirmed/error.
- No offline business outbox, only read-only last available display if ever added.

## Sheet schema
- Ghi_nhan: ID; Ngày; Scan QR; Mã cửa hàng; DO; Số kiện; Vị trí; Thời gian; STT kiện; Người thao tác; Trạng thái; Phiên bản; Cập nhật lúc.
- Vi_tri: Mã vị trí; Trạng thái; Người cập nhật; Cập nhật lúc.
- Nhat_ky: Mã sự kiện; ID bản ghi; Thao tác; Phiên bản; Thời gian; Người thao tác; Ghi chú.
- Text-safe values: neutralize leading = + - @ against formula injection. Timezone Asia/Ho_Chi_Minh; date dd/MM/yyyy, time HH:mm:ss.

## Backend source contract — D172 implemented; E014 reconciliation is PR-only until protected release
- POST /api/obpp1291/session/login: verify current real user/password with existing InventoryCore credentials but issue only OBPP-specific session without bumping WEB/ANDROID/AGENT generation; response session_token, role, display_name. Rate-limit and revoke on account disable/password change.
- GET /api/obpp1291/locations; POST /locations; PATCH /locations/:code.
- GET /api/obpp1291/records?limit=50; POST /records; PATCH /records/:id; DELETE /records/:id.
- Mutations have operation_id UUID, expected_revision on edits and delete, and server-generated ID/time/actor. Deduplicate operation_id with transaction. Conflicting revisions return HTTP409.
- Store records, mutations, and durable Sheet outbox atomically under an isolated OBPP namespace; never reuse shortage/picklist IDs or queries. GSheet operations are idempotent by record ID/revision; 429/5xx bounded retry/backoff; status PENDING/SYNCED/ERROR with no fake success.
- Prefer push/delta realtime; no per-user heartbeat/Sheet polling. A small coalescing window for Sheets low usage; measure p95 under comparable field load, no hard seconds SLA without proof.
- New Sheet is private and requires explicit runtime service identity access, not guaranteed by connected Drive account.

## Acceptance
- Valid 1/4, 3/3, 1/1; invalid 0/4, 5/4, incomplete/non-digit, formula string, overlong, leading-zero DO.
- 2-user concurrent edit 409, double scanner Enter, duplicate operation retries, offline/reconnect, 429 retry, Sheet permission loss, midnight VN, location rename/archive.
- Role positive and negative, OBPP independent session, no logout of active Agent/Inventory sessions, no public provider auth bypass.
- Source CI and Android debug assemble PASS separately from signed APK/field/Sheet sync/Owner PASS.

## Release guard
- Existing Sheet verified; D172 Worker routes and private SQLite tables previously deployed; signed OBPP v2 is in production. All E014 mutations remain PR-only until scoped approval receipt, CI, merge, exact Worker readback and separate signed APK. No new resource, Stable or Inventory app release. Owner FIELD PASS remains pending.

## D172-E006 Owner release + updater

- Owner yêu cầu cập nhật GitHub Releases hiếm (1–2 PDA), kiểm tra khi mở/manual; gói APK package D172 riêng, ký số cố định, SHA-256. Không thay đổi manifest/kênh OTA Inventory.
- D172 không tự đóng sau code, release hoặc FIELD PASS; chỉ Owner có thể yêu cầu đóng D172 và mở Dxxx mới.
- Code scope được Owner cho phép: handler độc lập trên Worker đã đăng ký và các bảng `obpp_*` trong existing InventoryCore SQLite; không thay business Báo hàng và Confirm Picklist.
- Service account đã được share Writer sheet D172, quyền Google vẫn cần runtime proof. Sheet identity chọn bằng Drive metadata exact title + SHA-256 fingerprint ID, fail-closed nếu khác hoặc không có. Có thể bổ sung private runtime var để tăng tốc; không commit Sheet ID/secret.
- Data: ghi giao dịch DO SQLite trước; outbox claim/lease và audit, sync Sheet event-driven có đối chiếu ID ngăn duplicate, nếu Google lỗi thì giữ PENDING, không trả SYNCED giả.
- Nghiệm thu: PR exact source + CI / worker health / private Sheet actual write / Android signed channel / kiểm thử MT90/DT50 đều riêng; FIELD/Owner PASS chưa mặc nhiên.


## D172-E010 — Field login HTTP500 remediation (22/10/2026)

- v1 FIELD FAIL: attempted shared Firebase SUPRA Inventory account login returns HTTP500, no Owner acceptance.
- Strict account mapping: only existing active InventoryCore user with matching Firebase UID and effective/base role ADMIN, PICKPACK_ADMIN or ROOT; do not grant access just because an arbitrary Firebase Auth account exists.
- Non-privileged login follows the same `ensureFirebasePasswordReady` and fallback legacy-password migration as Inventory Web; privileged root/admin/tamnv2/vps obey the existing one-time-code policy and may request a code via existing `/api/auth/privileged-code`. Passwords/one-time codes are never stored in new app or repo.
- D172 OBPP-specific session generation must not activate or displace Inventory WEB/ANDROID or AGENT session generations.
- Invalid credentials must yield 401, insufficient role 403, operational unavailable cases bounded 503 with non-sensitive stage code; no generic HTTP500 without diagnostics. UI shows an allowed server error code without raw stack/body.
- Production deployment accepted by Owner in D172-E010 is scoped to the existing Worker login handler plus separately signed OBPP Android APK; require exact SHA receipt, all code/authority CI, Worker `/health.source_commit` equal protected merge commit, OBPP status `READY/SCOPED_CONNECTED`, unauthenticated negative login 401 before publishing v2. This is not evidence of valid-user login success or Sheet writes, both require real field testing.


## D172-E012 — Firebase UID có dấu `:`

InventoryCore tạo tài khoản được quản lý với user_id/Firebase UID role-prefixed như `admin:<username>` và `pickpack_admin:<username>`. Endpoint `/obpp1291/session/activate` phải chấp nhận những Firebase UID hiện hữu này (độ dài tối đa 128, ký tự ASCII trong tập cho phép), thông qua SQL tham số; không tự tạo/chuyển mã UID. `session/check` xác minh cùng UID/generation và hoạt động độc lập với WEB, ANDROID, AGENT. Hồi quy: test trực tiếp handler activation/check cho tài khoản hợp lệ có dấu `:`, lặp login tăng generation, phiên cũ revoked, chuỗi lệnh SQL/control bị từ chối. E012 chỉ triển khai Worker trên existing official host, không nâng APK v2. FIELD PASS đòi hỏi đăng nhập thực trên máy của Owner và kiểm tra QR/Sheet.

## D172-E014 — Ghi nhận/đồng bộ và UI sau field fail (Owner approved 22/10/2026)

- 100 DO/ngày và 1–2 PDA là quy mô thiết kế. Người dùng lưu QR/ vị trí chỉ thành công khi authoritative SQLite transaction committed, không trả Sheet SYNCED nếu chưa nhận ACK từ Google. Có 3 trạng thái tiếng Việt: `SYNCED → Đã đồng bộ`, `PENDING → Đang đồng bộ`, `ERROR → Lỗi đồng bộ`; ERROR không làm mất outbox và vẫn thử lại.
- Ghi Sheet theo thao tác, index first-column cache theo mỗi batch, một drainer lease trên obpp_* SQLite, giới hạn lô; trường hợp 429/5xx/timeout tự retry trên lịch cron 5 phút đã đăng ký. Không tự thêm Cron, không Apps Script UrlFetch trong đường nóng. Manual `POST /api/obpp1291/sync` xác thực phiên OBPP, cập nhật trạng thái/lấy dữ liệu lại.
- Đồng bộ ngược bằng Drive `modifiedTime` + Sheets API scope của SA hiện hữu, tối đa lịch cron 5 phút, nút thủ công có thể force; chỉ áp dụng chỉnh sửa bản ghi có ID, `revision` khớp và Core `SYNCED`. Sửa mã cửa hàng/DO/số kiện/vị trí/raw QR/STT hợp lệ ghi audit `SHEET_EDIT`, Core revision tăng, enqueue lại. Không nhập dữ liệu vô danh từ Sheet, không override row PENDING/ERROR hoặc revision không khớp. Vị trí có `sheet_key` ổn định ở cột E và `revision` cột F; v1–v2 tự backfill 3 vị trí cũ qua outbox có audit. Nhãn trạng thái nguồn Google phải là `Đang sử dụng` hoặc `Ngừng dùng`. Trường hợp conflict giữ server, chờ xử lý thủ công.
- **Không hứa Google Sheet -> app tức thời trong mọi tình huống.** D172-E014 không tạo Apps Script project/trigger mới ngoài project-scope. Webhook `onEdit` được Owner duyệt về mặt phương án nhưng chỉ được kích hoạt khi resource identity/trigger đã đăng ký và bảo vệ chữ ký, authority+scope cùng PR. Phương án đang code: có thay đổi Sheets thì đối soát theo lịch hiện có hoặc bấm nút thủ công; không tạo polling từng PDA và không ảnh hưởng Pickface Damage UrlFetch.
- UI nhãn Mã cửa hàng, DO, Số kiện nằm ngoài field, input trống không placeholder; scan QR vẫn tách thông tin và người dùng bấm Lưu. Danh sách history chỉ có record chưa deleted, ngày VN dd/MM/yyyy HH:mm:ss; cho checkbox chọn nhiều, Chọn tất cả, Bỏ chọn, xác nhận Xóa đã chọn. Backend bulk-delete một transaction tối đa 100 với operation_id chống lặp + expected_revision CAS cho từng bản ghi, tombstone và audit Sheet.
- Hồi quy bắt buộc: nhiều PDA tạo vị trí cùng lúc không nhân đôi; 429/403 Google; cùng DO QR scan rapid; retry sau tắt app; vị trí Sheet rename/active; record Sheet edited revision conflict; cùng lúc app + Sheet sửa; batch delete 0/1/50/100, logout/token 401, old APK v2 tương thích backend, time VN qua ngày mới; số request Sheets và DO mỗi 100 DO đo sau rollout. Chỉ technical CI PASS không đủ coi là physical Google write FIELD PASS.

## D172-E016 — Google Sheets ValueRange update hotfix (22/10/2026)

- Khi ghi cập nhật một vị trí/bản ghi đã có, JSON `ValueRange.range` và URL `spreadsheets.values.update` dùng cùng A1 range có quote tên tab và đủ cột A:F/A:M; khác range là lỗi thử nghiệm và không được ACK `SYNCED` giả.
- Khi append cũng gửi `range` trùng path append. Test thực thi giả lập Google phải chặn mọi request có body.range khác URL và chứng minh update không chèn dòng trùng. Không thay đổi OBPP v3 APK; chỉ bản Worker mới phải vượt guarded release.
- Không tự coi PR CI hoặc tag APK là xác nhận ghi vào private Sheet; yêu cầu quan sát Google Ghi_nhan/Vi_tri/Nhat_ky thực, lỗi/retry, Apps Script quota và thử dữ liệu trên PDA.

### D172-E016: timezone và nghiệm thu thực tế (22/10/2026)

- UTC ISO là chuẩn lưu trữ trong Core; mọi trường thời gian hiển thị cho nhân sự trên Google Sheet `Ghi_nhan!M`, `Vi_tri!D`, `Nhat_ky!E` phải là chuỗi `dd/MM/yyyy HH:mm:ss` timezone Việt Nam (UTC+07); ngày và giờ nghiệp vụ `Ghi_nhan!B/H` vẫn lấy từ time VN trên Core. Không dịch UTC hai lần và không thay giá trị timestamp nguồn.
- 8 ô thời gian cũ thực tế trên native Sheet đã chuyển sang giờ VN và được đọc lại xác nhận. Ở thời điểm kiểm tra `Ghi_nhan` chỉ có header, `Vi_tri` bốn vị trí; chưa có bằng chứng field sync QR pass. `Lỗi đồng bộ` là FAILURE không được hiển thị `Đã đồng bộ` giả. Worker's exact A1 update writer E016 được scoped PR CI và Production deploy kiểm soát; cần proof backend và real-sheet qua authenticated PDA app.


## D172-E018 — UX A · Cloud authoritative · Sheet one-way mirror · Điều phối Pick Pack (Owner 22/10/2026)

### Phạm vi và thiết kế
- D172 là ứng dụng tạm thời độc lập theo chức năng “Ghi nhận hàng rớt”, cùng existing Cloudflare Worker/InventoryCore/Firebase identity với Báo hàng nhưng chỉ mở rộng D172-scoped API `/api/obpp1291/*`, SQLite `obpp_*` và Android package/channel D172. Không thêm Worker/DO/Firebase project/GAS và không chạm Báo hàng, Agent, Confirm Picklist, stable.
- D172 được giữ mở đến khi Owner chốt đóng. Mọi yêu cầu D173/khác sau khi D170/D171 hoàn thành phải ở workstream riêng, không gộp D172.
- UI phương án A “Enterprise Blue”: nền sáng/xanh navy, typography rõ, khoảng chạm phù hợp PDA, nhãn Mã cửa hàng/DO/Số kiện **ngoài ô**, ô trống không placeholder rối, cụm QR, nút Lưu nổi bật, lịch sử có checkbox/chọn tất cả/xóa nhiều, badge Đã đồng bộ/Đang đồng bộ/Lỗi đồng bộ, tab vị trí thêm/đổi tên/ngừng dùng. Giữ parser scanner-wedge+Enter và bước Lưu tường minh; mockup máy ảnh chỉ là tham khảo thẩm mỹ, không bổ sung camera scanner. Màn hình đăng nhập hỗ trợ mã một lần khi thực sự áp dụng, thông báo lỗi ngắn. Không hiện text “Owner”, “AI”, hướng dẫn kiến trúc/CI/GitHub hệ thống hay developer trace cho nhân sự. Chỉ giữ tác vụ, trạng thái, lỗi hữu ích và xác nhận hành động phá hủy.
- Chưa có Owner authorization triển khai giao diện A và role mới lên runtime tại checkpoint này; bắt đầu code sau impact review cụ thể theo gate hiện hành.

### Quyền và phân tách user
- Firebase và InventoryCore managed-user là nguồn tài khoản duy nhất. Thêm “Điều phối Pick Pack” dưới dạng năng lực hẹp chuyên D172 (không đồng nhất với `PICKPACK_ADMIN`). Có thể cấp từ màn hình quản lý người dùng trên Web Báo hàng bởi nhân sự được phép quản trị; tài khoản Điều phối không đăng nhập/sử dụng Web, Android Inventory, Agent hoặc Picklist.
- Cấm triển khai bằng cách chỉ ẩn mục menu. Phải cập nhật server-side login allowlist, `requireUser`, quyền endpoint, Firebase custom claims/session-channel, effective/base role check; không cho một account mới đạt quyền qua email/Firebase-only, không làm thay đổi generation các kênh WEB/ANDROID/AGENT hiện có. OBPP session là kênh riêng.
- Đề xuất kỹ thuật cần impact review: role chuyên biệt `OBPP_COORDINATOR` mặc định deny mọi kênh ngoài OBPP, giữ Admin/Root/authorized quản trị viên tạo từ Web qua endpoint account provisioning hiện có với whitelist hẹp. Tránh cấp `PICKPACK_ADMIN` để “login được D172” vì đồng nghĩa thêm quyền Agent/Web. Quyền chính xác của người cấp và quy tắc chuyển/khóa/mật khẩu phải được review trước mutation. Không tự đổi schema chung nếu chưa rà soát đầy đủ.
- Kiểm thử: Điều phối đăng nhập D172 PASS, thử `/api/auth/login` cho WEB/ANDROID hoặc Agent FAIL ở backend, dù gọi API trực tiếp; các vai trò hiện tại không mất quyền; đổi/khóa/mất phiên D172 chỉ ảnh hưởng kênh riêng; tạo account không kick các phiên đang chạy.

### Google Sheet chỉ đọc và luồng dữ liệu
- **Authoritative**: giao dịch ghi Core SQLite atomically + immutable audit + outbox. **Mirror**: Ghi_nhan/Vi_tri/Nhat_ky phản ánh Core, không quyết định quyền hay trạng thái kinh doanh.
- Xóa/cấm `reconcileObppSheetEdits` Google→Core trong nút `/api/obpp1291/sync` và scheduled cron; chỉ Core→Sheets. Core không nhận `SYSTEM_SHEET` edits nữa. Nếu người có quyền Editor chỉnh Sheet, phần thay đổi không thể được nhập ngược, phải tự phục hồi qua so sánh id/revision/content và batch repair Core→Sheet; Viewer không có quyền sửa. Cần thiết kế cẩn thận khi phục hồi dòng bị xóa/thay đổi thứ tự/đổi ID để tránh duplicate, giữ audit Core.
- Quản lý access Sheet: cấp Viewer cho người xem, service account Writer; có thể protected ranges để bảo vệ trước thao tác vô ý của editor. Không public-link Editor. Tạo/chỉnh quyền Google Sheets/Drive chỉ sau permission/scope review rõ ràng.
- Bỏ `resolveObppSheetId` hard readiness gate trước mọi `/api/obpp1291/*` request; auth, CRUD luôn phụ thuộc Core/Firebase, không phụ thuộc Sheets; sync riêng báo lỗi/PENDING rõ ràng. Cập nhật có event-driven drain `ctx.waitUntil`, một lease/capped batch, retry backoff ở existing 5 phút cron, không thêm GAS/trigger/consumer polling. Không hứa 0 giây; throttle batch trước Sheets quota 60 writes/min per SA, tránh chặn hoạt động Core.
- Đối soát: cột key/revision + immutable id, định kỳ hoặc on-demand kiểm tra drift; khi không có đổi Core nhưng Sheet bị sửa trực tiếp vẫn phải phục hồi (không chỉ drain outbox rỗng). Đối soát theo batch/chunk để tránh đọc full-sheet mỗi lần/cron; không xóa bản ghi Core hay tái nhập dữ liệu Sheet. Offline vẫn không lưu nghiệp vụ.
- Thực trạng trước E018: `service/src/index.ts` gọi `reconcileObppSheetEdits` ở sync API và cron; `service/src/obpp1291-core.ts` chấp nhận `SYSTEM_SHEET`; `resolveObppSheetId` chạy trước cả login. `drainObppSheets` đã event-driven+retry, max 30 events/invocation với index theo tab. E018 không mặc định đã được runtime áp dụng.

### Usage tham chiếu, cần đo sau rollout
- Tải thiết kế ~100 DO/ngày, giả định 1–4 QR/DO => 100–400 record/ngày, khoảng 3.000–12.000 record/30 ngày. Mỗi record tạo ít nhất RECORD và AUDIT outbox events; Sheet khoảng 200–800 writes/ngày (6.000–24.000/tháng) trước chỉnh sửa/retry và vị trí. Đối soát/batch chỉ đọc theo thay đổi để giới hạn request Google, không tạo read loops.
- Worker API, DO compute request, DO duration, SQLite rows written/read shared account/project với Báo hàng. Khung ước lượng bước đầu khoảng 5–15 DO requests / bản ghi cộng phiên xem lịch sử và cron/fail retries => 500–6.000 DO calls/ngày trước các nghiệp vụ khác. Đây là **ước lượng thiết kế**, không phải Billing field measurement. Cần thống kê riêng per-route bằng counters/event-source hiện có, không lưu raw QR/PII và không thêm synchronous telemetry SQL per scan, sau đó so sánh với usage cả tài khoản và quota shared.
- Google Sheets API: giới hạn mặc định 60 read + 60 write/phút trên mỗi user/service account và 300/phút/project, có thể HTTP429; dùng batch coalescing/rate-limit/backoff. Cloudflare Workers Paid 10M requests/tháng kèm phí nền và DO 1M requests/tháng gồm cả toàn bộ app trong tài khoản; không khẳng định chi phí tăng bằng 0 khi chưa có bill/DO duration field proof.
- Gate trước code: phân tích chức năng common account provisioning và auth deny-by-default, ràng buộc data/schema/release; không thay code Báo hàng/Picklist trừ đường quản trị danh tính được Owner yêu cầu, và chỉ qua D172 review, source CI, protected PR, release receipt, Owner physical verification. D170/D171/Stable tách riêng.

## D172-E022 — Owner chỉnh sửa 13 yêu cầu về vị trí, lịch sử, Google Sheets (22/10/2026)

**Trạng thái:** yêu cầu Owner đã chốt, CODE-ONLY CANDIDATE. Chưa đổi dữ liệu Sheet, chưa cấp quyền mới, chưa triển khai; D172 không tự đóng, D170/D171/Agent/Báo hàng/Stable không thay đổi.

### UI Android D172
- Ba tab ghim cố định dưới cùng: Nghiệp vụ – Vị trí – Lịch sử; tab chọn nổi bật. Lịch sử chuyển hẳn khỏi Nghiệp vụ; tự làm mới trạng thái không làm mất draft hoặc nhảy về đầu màn hình.
- Lịch sử hai dòng: dd/MM/yyyy HH:mm:ss của lần tạo đầu tiên; dòng 2 MCH | DO | N kiện (TỔNG, không phải STT kiện) | Vị trí. Nền SYNCED xanh nhạt, PENDING vàng nhạt, ERROR đỏ nhạt. Không hiển thị chữ trạng thái trong item; có mô tả accessibility.
- Dùng cùng mẫu checkbox và thanh Chọn tất cả/Bỏ chọn/Xóa đã chọn cho Lịch sử và Vị trí, hỗ trợ 1/nhiều/tất cả, xác nhận hủy dữ liệu, CAS cho đồng thời.
- Vị trí chỉ Thêm/Sửa/Xóa; không hiển thị trạng thái đang sử dụng/ngừng dùng. Spinner Vị trí nằm cùng hàng với nhãn, căn giống các trường Mã cửa hàng/DO/Số kiện.
- Tạo bản ghi thành công mặc định focus trở lại Scan QR. Nếu QR mờ, cho phép bỏ trống QR và nhập MCH/DO/tổng số kiện/vị trí; lưu raw_scan là Người dùng nhập thủ công, parcel_index=null. Scanner-wedge/Enter + parser hợp lệ vẫn giữ.
- Màu nền cập nhật khi trạng thái Service đổi mà không cần bấm nút đồng bộ; dùng cơ chế foreground bounded/delta thích hợp, không thêm polling nền liên tục/FCM/Firebase Rules. Nút thủ công chỉ dành cho retry; không tuyên bố websocket realtime hoặc SLA chưa đo.

### Service và Google Sheets
- Core SQLite là nguồn duy nhất; CRUD thành công và sheet mirror là hai trạng thái khác nhau; Core phát outbox, Google ACK quyết định sync_status. Lỗi 429/5xx/backoff/lease không mất bản ghi và không duplicate.
- Đổi tên tab của đúng spreadsheet scope: Ghi_nhan => Ghi nhận Rớt; Vi_tri => Vị trí; Nhat_ky => Nhật ký thao tác. Phải phối hợp code Worker và dữ liệu Sheet, không rename trước khi backend chấp nhận.
- Ghi nhận Rớt chỉ còn 10 cột theo thứ tự: ID, Ngày, Thời gian, Scan QR, Mã cửa hàng, DO, Số kiện, Vị trí, Người thao tác, Cập nhật lúc. Ngày/Thời gian = lần CREATE đầu tiên (VN); Cập nhật lúc = sửa cuối (VN). Người thao tác = tên hiển thị của người dùng đã xác thực, không thêm role/prefix.
- Lỗi đã chứng minh từ metadata: Ghi_nhan freeze 7, header nằm hàng 7 trong khi dữ liệu ghi trên header. Phải normalize header hàng 1, freeze 1, giữ các record thực có ID, schema 10 cột, xác minh duplicate; ghi mới luôn append dưới dữ liệu, không ghi đè dòng hiện tại. Không xóa dữ liệu lịch sử để sửa header.
- Xóa lịch sử là hard-delete obpp_records và deleteDimension dòng Sheet theo ID; không để soft-delete và không xuất chữ Đã xóa. Chỉ giữ audit tối thiểu không chứa QR và bản ghi delete-intent/idempotency cần thiết để thử lại đến khi Google ACK. Xử lý delete-before-append, retry/trùng, stale revision, CAS all-or-none batch <=100; không tái tạo dòng Sheet đã xóa từ outbox hoặc drift repair.
- Xóa vị trí một/nhiều/tất cả hard-delete obpp_locations và dòng tab Vị trí. Bản ghi lịch sử trước đó vẫn giữ chuỗi tên vị trí; vị trí xóa không được phép chọn để lưu mới. Khi tái tạo trùng tên, generation/delete event cũ không được xóa bản mới.
- Google Sheets chỉ bản sao một chiều Core→Sheet; mọi sửa trực tiếp trên Sheet được đồng bộ phục hồi từ Core, tuyệt đối không ngược lại. Trước migration/deletion cần snapshot, kiểm tra Sheet metadata và quyền, backup/readback; không commit/log raw QR hoặc staff data.

### Ma trận ảnh hưởng và nghiệm thu
- Phạm vi code: obpp1291 Android, service/src/obpp1291-core.ts, service/src/obpp1291-sheets.ts, tuyến API riêng và header tên người thao tác đã xác thực, CI/test/release receipt. Không đổi luồng Agent, Picker/Reporter/Inventory Web, WMS, Firebase rules, Stable hoặc OTA Báo hàng.
- Tests: QR/manual, ghi 1/100/400, loại trừ STT kiện; Google 429/503; header sai row7 & record row1..6; append, edit, delete 1/50/100; vị trí CRUD concurrent; idempotency/retry; Sheet sync race vs delete; stale expected_revision; timestamp VN create/update; chữ/tên Actor; app foreground/resume/background/selection/scroll; older APK v3/v4; auth Coordinator vs Inventory deny.
- Thứ tự deploy an toàn: PR source + authority/continuity CI => exact SHA guarded Worker backward-compatible => migration private Sheet & verify headers/rows => separate signed OBPP APK => field QR-delete-status proof. Nếu không có cơ chế rollback hoặc backup, giữ CODE-ONLY không triển khai hủy dữ liệu. FIELD/OWNER PASS luôn cần Owner nghiệm thu.

## D172-E026 — 6 lỗi phát sinh v5, sửa cùng D172 (22/10/2026)

1. **Tab Lịch sử**: khi bấm phải render ngay; refresh async giữ tab/scroll và trạng thái chọn. Lỗi v5: chuyển tab chỉ gọi GET và chỉ rerender khi dữ liệu thay đổi, tab trống nếu JSON bằng bản đang có.
2. **Icon**: icon riêng OB × PP1291 dùng hình thùng hàng rớt và định vị/cảnh báo, không dùng icon Android mặc định; build signed cùng package hiện tại.
3. **Đăng nhập**: danh tính/mật khẩu kiểm tra qua Firebase/InventoryCore hiện có. Phiên D172 riêng là chuỗi ngẫu nhiên 256-bit, lưu duy nhất SHA256 trong Core và mã hóa Android Keystore ở thiết bị, **không hết hạn theo đồng hồ**. Mỗi user chỉ một phiên D172: đăng nhập thiết bị khác hủy phiên cũ; tự logout hủy; tài khoản bị khóa hoặc đổi mật khẩu hủy. Không áp dụng sang Inventory Web/Android, Agent, Picklist. JWT D172 v5 cũ chỉ chấp nhận đến khi hết hạn tự nhiên, không tái cấp.
4. **Trạng thái đồng bộ**: PENDING không có nghĩa Sheet chưa có dữ liệu. Worker ACK khi Google ghi thành công, Core cập nhật SYNCED. Khi Sheet có đúng ID + giá trị phiên bản nhưng ACK bị gián đoạn, đối soát từ Core→Sheet xác nhận qua endpoint Core nội bộ, không tạo lại dòng; App tự làm mới foreground lúc pending (5s) hoặc ổn định (30s). Không coi HTTP tạo thành công là Google ACK, không claim realtime ngay khi Android background. Màu nền xanh/vàng/đỏ theo Core thực.
5. **Log**: App riêng ghi sự kiện chức năng, lỗi HTTP, thời gian đáp ứng, thông tin phiên bản/PDA và chỉ số usage cơ bản, **không ghi QR, MCH, DO, tài khoản, mật khẩu, token hoặc giá trị bản ghi**. WorkManager một lần mỗi ngày 21:15 giờ Việt Nam (có thể lệch do Android Doze), một lần thử lại sau 15 phút; vẫn lỗi thì giữ local và gửi lại cùng log ngày kế tiếp. Nút Gửi log ứng dụng trong menu cùng Kiểm tra cập nhật/Đăng xuất. Dùng chính Runtime Logs Core+Drive thư mục log Báo hàng và phân ngày đã đăng ký; file chứa tiền tố obpp1291 cùng payload.project OBPP1291, tuyệt đối không cấp tài khoản Google trên PDA. Chỉ xóa bundle trên PDA khi server trả DRIVE_SYNCED; BUFFERED không đủ điều kiện xóa. Dữ liệu log cá nhân/vị trí nhạy cảm phải được lọc.
6. **Đồng bộ thủ công**: popup xác nhận trước khi gọi; chặn double-click, có cooldown 60s ở App và kiểm soát bền vững 60s theo user trong InventoryCore, trả 429 + retry_after_seconds, không chạy Google repair khi bị từ chối. Tự động outbox/crons không chịu cooldown này và không cần xác nhận.

Triển khai đúng trình tự branch → PR → Source/Authority/Continuity PASS → exact source pin → protected merge → existing scoped Worker health SHA + session/sync tests → signed OBPP v6 APK + GitHub OTA → Owner field test. D172 vẫn mở và Owner FIELD PASS chỉ khi Owner xác nhận; D170/D171, Stable, Firebase Rules, Inventory Android/Agent không bị thay đổi. Các giới hạn được đo trong CI và thiết bị thực, không coi code và mock tests thay cho nghiệm thu Google/Drive.

## D172-E029 — UI compact cho PDA và menu thao tác phụ

- Quy cách Android riêng (không sửa Android Báo hàng): khung lề 12dp, header một hàng 18sp + tên tài khoản 12sp, menu ⋮ 40dp; khoảng cách khối 5–10dp, input 44dp, CTA Lưu 46dp, ba tab dưới 42dp; cỡ chữ nội dung 13–16sp, tối ưu tương phản.
- Nghiệp vụ: QR + nút Tách QR nhỏ chung hàng; Mã cửa hàng / DO là cặp input label-above; Số kiện / Vị trí là cặp input label-above; giữ Enter/QR parser, ID và tổng số kiện, lưu và focus. Nút phụ không vượt kích thước CTA.
- Vị trí: ô mới + Thêm chung hàng; thanh Chọn tất cả / Xóa đã chọn (n) cao 38dp; mỗi dòng mã vị trí/checkbox gọn, giữ nhấn giữ đổi tên và xác nhận xóa.
- Lịch sử: mỗi mục nền theo Core sync state, ngày giờ + trạng thái nhỏ dòng đầu, thông tin MCH/DO/tổng kiện/vị trí dòng sau có thể quấn chữ, không ellipsis mất mã; giữ chọn nhiều, xóa và nhấn giữ sửa.
- Không đặt Đồng bộ dưới các tab; đưa Đồng bộ ngay vào ⋮, giữ xác nhận và cooldown Core 60s. Gửi log thủ công cũng ở ⋮ nhưng chỉ gọi uploader sau xác nhận; lịch tự động 21:15 và retry/Drive ACK nguyên vẹn.
- Kiểm thử: Android Gradle build + source contract cho ba tab, đủ trường, scanner/lưu/đổi tên/xóa/màu sync, popup; phải nghiệm thu hiển thị thực trên PDA. Không tăng số request hoặc mở rộng provider.


## D172-E034 — Ghi Google Sheet không lệch cột, không mang định dạng header
- Với bản ghi, ánh xạ vật lý bất biến A:J: ID, Ngày, Thời gian, Scan QR, Mã cửa hàng, DO, Số kiện, Vị trí, Người thao tác, Cập nhật lúc. Không suy ra tọa độ từ vùng dữ liệu người dùng đang hiển thị, cột ẩn, filter, hay heuristic của `spreadsheets.values.append`.
- Writer sử dụng Google Sheets GridData `appendCells` hoặc `updateCells` trên `sheetId` chính xác, mọi dòng nội dung mang nền trắng và chữ thường; dòng header (row1) không thay đổi. Đọc đủ các cột của từng tab để lập chỉ mục bản ghi vật lý. Không đọc Sheet làm nguồn nghiệp vụ hoặc tự động thêm dòng sai. Retry/ACK theo InventoryCore như cũ.
- Khi phát hiện di sản dịch cột A trống, B có UUID của Core, C là ngày hợp lệ, index nhận diện row theo ID ở B. Đối soát từ Core cập nhật A:J ngay tại hàng cũ, xóa dữ liệu dư K, không nhân đôi ID và không thay đổi dữ liệu gốc tại Core.
- Google Sheet thuộc tập tài nguyên đã đăng ký; phục hồi thực địa E034 có tab sao lưu ẩn cùng Sheet, chỉ sửa dòng sai được Owner chỉ ra và bỏ định dạng cũ của hàng dữ liệu. Đóng D172 chỉ khi kiểm tra ghi mới lúc A ẩn, định dạng không nhân bản, thời gian VN và các trạng thái Google ACK đúng trên thiết bị thật.


### D172-E035 — Quy tắc triển khai E034
Đây là sửa lỗi **server/Cloud-only**, APK v7 không cần build/ký/cập nhật. Chỉ `service/src/obpp1291-sheets.ts` thay đổi nghiệp vụ; thêm kiểm thử Writer và gate bảo vệ. Chỉ triển khai Worker hiện hữu trên nhánh `main` sau CI/authority/continuity và phê duyệt Owner; không được làm mới tag `obpp1291-v7` hoặc `obpp1291-latest.json`. Kiểm tra `/health.source_commit` khớp merge commit, `/api/obpp1291/status` READY/SCOPED_CONNECTED và Google Sheet giữ A:J, không có nền xanh/chữ đậm ở các bản ghi. Không tạo bản ghi nghiệp vụ giả trên Sheet production để thử nghiệm; dùng CI mock fixture và dữ liệu thực mới khi Owner thao tác. FIELD/OWNER PASS vẫn FALSE đến khi Owner nghiệm thu.

## D172-E038 — Owner yêu cầu draft QR, chặn trùng nghiệp vụ và cột K Ghi chú (23/10/2026; REQUIREMENTS INTAKE ONLY)

**Nguồn:** Owner yêu cầu trực tiếp ba hành vi. Hồ sơ yêu cầu đã tiếp nhận, **chưa phải mã nguồn, phê duyệt phương án triển khai hoặc mở quyền release**. D172 E034/E036 Worker đã phát hành, APK v7 giữ nguyên; E034 real field check vẫn chưa PASS. Chỉ D172 Android package riêng + existing OBPP Core/Writer + đúng private native Sheet đã đăng ký. Không sửa D170/D171, Agent, Inventory app, Firebase Rules, Worker Stable, resource khác.

1. **Local-first input draft**: khi scanner Enter / Tách QR thành công, giữ QR + Mã cửa hàng + DO + tổng Số kiện + Vị trí + Ghi chú trong draft của phiên/thiết bị. Khi chuyển tab, tái dựng view, tải vị trí/lịch sử, quay lại hoặc app được tái tạo, form khôi phục giá trị đã nhập/sửa. Đề xuất persist draft cục bộ có mã hóa/Keystore và ràng buộc tài khoản/phiên; xóa khi logout/account switch; không thêm outbox offline, không gửi nghiệp vụ trước nút LƯU. QR mới thay bản nháp hiện hành (clear ghi chú trước để tránh gán nhầm); người dùng sửa thủ công thì draft cập nhật tức thời. Một bản nháp đang chỉnh sửa record cũ phải tách biệt với draft tạo mới. Sau khi **Core authoritative POST/PATCH thành công**, xóa draft/form, chuyển về Nghiệp vụ và focus Quét QR; Google Sheet ACK có thể PENDING. Khi HTTP lỗi, timeout chưa xác nhận, duplicate 409 hoặc offline, giữ draft; dùng operation_id ổn định để retry chủ động mà không tạo hai giao dịch. Không tự gửi lại khi có mạng.
2. **Exact-content duplicate**: operation_id idempotency hiện hữu chưa đủ; cấm cùng nội dung nghiệp vụ tồn tại thành hai bản ghi active dù hai request có operation_id khác nhau. Đề xuất identity: raw QR đã chuẩn hóa (hoặc sentinel nhập tay), store_code, do_code, total_parcels, parcel_index, location, và Ghi chú đã chuẩn hóa. **Không** tính id, thời gian ghi nhận, actor, sync_status hay revision. Ghi chú khác thì không phải “trùng toàn bộ” theo câu chữ Owner; muốn chặn cùng QR bất chấp ghi chú phải có quyết định khác (không suy). App có thể cảnh báo sớm bằng cache; Cloud/SQLite trong cùng transaction là authority và trả 409 DUPLICATE_RECORD; không tạo outbox/audit/Sheet write, không xóa draft. PATCH phải loại trừ chính record ID; retry cùng operation_id trả kết quả cũ. Không xóa/gộp lịch sử cũ khi migrate; thẩm tra duplicate legacy trước UNIQUE key/index.
3. **Ghi chú**: nhãn Ghi chú một dòng, bên dưới multiline EditText cao 132dp (3×44dp), ngay trên LƯU GHI NHẬN; không ghép nhãn trên dòng input. Không bắt buộc, đề xuất tối đa 500 ký tự, bảo toàn newline hợp lệ; không log nội dung QR/note/DO/MCH. Lịch sử xem/sửa note; API POST/PATCH/GET và isolated Core obpp_records thêm note TEXT NOT NULL DEFAULT '' để APK v7 tương thích. Core-to-Sheets mapper mở rộng A:K, header K1 chính xác Ghi chú; A:J bất biến, mở rộng grid nếu đang 10 cột. **E034 Worker hiện dùng K làm ô dọn sai lệch cũ trên updateCells**; phải bỏ unconditional K clearing/điều chỉnh legacy row correction trước khi note có hiệu lực. repairObppSheetMirror đọc/đối chiếu A:K; header/freeze/style row1 được bảo toàn, dòng nội dung nền trắng/chữ thường. Bảo vệ chống công thức bảng tính (=,+,-,@ đầu ô), đồng thời giữ multiline Ghi chú.
4. **Rollout**: review requirement→component→contract→test→evidence trước code; branch PR chứa Android/UI, Core schema, Writer schema/header/mirror, tests và authority/continuity; exact SHA+CI PASS; chỉ sau lệnh deploy Owner mới phát hành existing Worker/health/schema readback, private Sheet snapshot/migration an toàn A:K/K1 với backup/readback, rồi signed OBPP APK mới cùng signing/OTA; backward compatibility APK v7. Không mutate Sheet trước Worker sẵn sàng và owner release gate.
5. **Test tối thiểu**: scan→chuyển 3 tab→quay lại/recreate/foreground, sửa field/ghi chú multiline, QR khác reset note, logout/new user tách draft, save success Core/Google PENDING focus, failure/timeout giữ draft, retry same op; duplicate cùng máy/hai PDA concurrently/different op id, manual-vs-QR normalization, note khác, delete→reinsert, PATCH self, lịch sử duplicate; Sheet K1/11 cột/cột A ẩn/legacy B:K/no K wipe/newline/formula; cron outbox/retry/ACK/repair, API 429/503, existing signed v7 compatibility, security/quota/regression tests. CI không thay Owner FIELD PASS.

**Impact review:** D169 accepted Inventory không thay đổi contract. D172 ảnh hưởng Android Activity/local draft, Worker OBPP routes, SQLite obpp_records migration/dedupe, private Sheet 11-col writer/repair. Shared Worker cần hồi quy D170/D171 auth/HA; không thêm provider resource. Extra per-save SQLite lookup/index và thêm cột Sheet; đo Cloudflare DO/SQLite, Sheets request/retry, latency thực tế trước kết luận usage. **NO CODE/DEPLOY AUTHORIZATION IN THIS RECORD.**

## D172-E039 — Owner approved E038 source implementation & isolated rollout (23/10/2026)

Owner explicit instruction “triển khai cho anh” after receiving E038 impact review. The E038 NO-CODE gate is superseded **only** for this narrowly scoped D172 package; E034 field and D172 overall Owner PASS remain FALSE. Implements:
- Android standalone encrypted ObppDraftStore; captures QR/store/DO/total/location/note across tabs and Activity rebuild, segregates drafts by login, clears only on Core save success/logout/new user, no offline business queuing, focus returns to QR. New QR resets stale note and record edit state. Exact duplicate 409 preserves unsent draft.
- Core obpp_records note TEXT NOT NULL DEFAULT '' with guard schema ALTER, exposed in GET, carried in POST/PATCH and sheet outbox. Serialized transaction duplicate check matches raw QR + store + DO + parcels/ordinal + location + normalized note, active rows only; 409 DUPLICATE_RECORD without audit/outbox; idempotent operation_id replay and optimistic edit conflict preserved.
- Google Sheets registered Ghi nhận Rớt physical A:K, K1 Ghi chú. Idempotent fail-closed guarded existing Sheet grid header migration; multiline-safe escaping and correct Core-to-Sheet mirror/reconciliation A:K. **Old E034 unconditional blank K clearing is removed**. Header A:J unchanged; physical column-A anchoring preserved with A hidden and B:K legacy row repair.
- CI source/Android scoped tests, Owner receipt gated to exact source candidate, existing Worker deployment+health+K1 readback then independently signed OBPP APK (not Inventory APK). No new cloud or logging provider, no Stable, Agent or Inventory permission change. Actual provider and PDA field operations remain Owner acceptance gates.

Important implementation caveat: if incoming new QR fails local parse or Core returns timeout/409, retaining draft is mandatory, and the user may explicitly correct/resend; new scan only replaces successful parsed draft. A v7 device does not send note and therefore writes empty K rather than failing. Source guard forbids merges with unrelated protected paths; no release while any CI fails.

## D172-E041 — Bo viền A:K cho dòng Ghi nhận Rớt khi cột A có dữ liệu (Owner request 23/10/2026)

- **Owner yêu cầu**: tại đúng private Sheet đã đăng ký, tab Ghi nhận Rớt, hàng dữ liệu nào có ID tại cột A (khác rỗng) thì tự động hiển thị đường viền mảnh cho toàn bộ 11 ô A:K. Không đóng khung các hàng chưa có ID; không thay đổi header, data, validation, bố cục, hoặc 2 tab liên quan.
- **Authority**: InventoryCore duy nhất ghi dữ liệu nghiệp vụ, Google Sheets chỉ mirror một chiều. Google Sheets native Conditional Formatting không có Border property được hỗ trợ cho quy tắc điều kiện; không tạo Google Apps Script/trigger/onEdit hoặc poll Sheets mới. Đối với Core-authored rows, Writer tự thêm userEnteredFormat.borders(top,bottom,left,right) vào chính request appendCells/updateCells hiện hữu nếu immutable ID tại physical A khác rỗng. Bốn cạnh kiểu SOLID màu xám sáng, nền trắng và chữ không đậm như E034, không làm sai cột khi A ẩn.
- **Dữ liệu đã có**: một lượt batchUpdate updateBorders cho chính các hàng đang có ID, kiểm tra A trên live Sheet trước khi áp dụng; không thêm viền vào hàng trống, không reset giá trị/chữ/nền, tránh đụng dòng tiêu đề hàng 1. Snapshot vùng đích và đối chiếu userEnteredFormat.borders sau sửa. Nếu có khoảng trống trong tương lai, chỉ áp dụng từng khoảng có A khác rỗng.
- **Không phải trigger khi người dùng tự sửa Sheet**: nếu chỉnh tay/copy vào cột A bên ngoài Worker, không có sự kiện tự động trong mô hình hiện tại. Dòng dữ liệu chỉ được tạo/sửa từ Core; lần Core→Sheet ghi tiếp sẽ căn lại viền. Không mở GAS vì trái thiết kế 1 chiều. Mọi dữ liệu ngoài Core có thể bị overwrite bởi quá trình reconcile.
- **Scope/usage**: Worker-only D172 existing service/src/obpp1291-sheets.ts; không cần build APK v9, không đổi auth, Inventory, Agent, Firebase, D170/D171, legacy Stable, hay thêm external resource. Không thêm Sheets API request khi có record mới hay sửa record. Một lượt cập nhật viền cho các dòng cũ có tính phí rất nhỏ. Yêu cầu source pinned, CI, protected merge, health exact SHA và xác minh formatting trên registered Sheet. Không tự chốt D172 FIELD/OWNER PASS.

## D172-E043 — DO-only unique: early reject before form, atomic Cloud save (23/10/2026)

**Owner request:** “sửa lại để trùng DO là sẽ từ chối cho nhập luôn, ko cần thiết trùng toàn bộ thông tin, có phải cập nhật app không?” This explicitly replaces the E038 full-business-record identity rule with **one active record for a DO across the entire history**. No grouping by store, date, QR, parcel ordinal, total parcels, location, note or actor. An existing six-parcel DO cannot create additional entries. Hard-delete permits reuse; do not automatically modify or delete historical duplicates. Editing own unchanged DO must remain allowed; changing a record's DO to another active DO is denied.

**Authority:** In isolated InventoryCore, index on `obpp_records(do_code,deleted)`; DO-only `SELECT id ... WHERE deleted=0 AND do_code=? AND id<>? LIMIT 1` within existing synchronous POST/PATCH transaction. Any two-PDA race is rejected at the Core before outbox/audit/Sheet write, HTTP 409 `DUPLICATE_DO`. `operation_id` retries remain idempotent. A separate authenticated GET `/api/obpp1291/records/do-check?do_code={digits}[&exclude_id={uuid}]` is read-only and returns boolean `duplicate` only; don't fetch up to 100 history rows for a global uniqueness decision. Validate DO [0-9]{1,24} and optional UUID, never leak other user's record details.

**APK:** Existing v8 still rejects duplicate on Save when Core is released, albeit legacy generic 409 message. A *new signed separate OBPP APK* is required for early rejection before accepting a freshly parsed QR and when manually entered DO loses focus/Enter. If preflight has network failure, preserve local draft with warning and refuse false “available” confirmation; authoritative Save is still protected. Cached blocked DO cannot bypass Save; preserve encrypted unsent QR draft for failed saves; success still resets inputs and returns QR focus. No new Web/Inventory app/Agent OTA.

**Usage:** One extra read-only Core query per explicit QR parse or completed manual DO input (at normal 100 scans/day ~100 extra Worker calls), and indexed per-save check in already-existing transaction. **No additional Sheets read/write calls**, no new Firebase/Cloudflare/GAS resource. No constant polling or keyboard-per-character queries. No extra Sheet columns or changes to E041 A:K borders. Watch DO database read, Worker request count and scan-response latency; never trade away atomic save.

**Release:** exact Owner source receipt pinned; scoped branch→PR→D172 backend TS tests, Android parser/build/signing CI, authority+continuity PASS→protected merge→Worker /health exact merge SHA/OBPP status→ signed `obpp1291-v9` GitHub release+OTA manifest→ Owner validates early QR duplicate/manual DO duplicate, two PDAs concurrently, edit same DO vs different DO, hard-delete-reinsert, A:K correct and no new Sheet row for reject. Retain FIELD/OWNER PASS=false pending field confirmation. D169 accepted base, D170/D171, old Stable, Firebase Rules, legacy Agent, unrelated services untouched.


## D172-E043 — Owner chốt chỉ sửa Cloud, giữ APK v8 (23/10/2026)

**Quyết định mới nhất**: “Anh chọn hướng không cần cập nhật apk. Em tiến hành xử lí cho anh”. Quyết định này **thay thế hoàn toàn phương án APK v9/early GET preflight** mô tả ngay phần E043 ở trên. Chỉ áp dụng thay đổi Worker/InventoryCore khi bấm Lưu từ APK v8 hiện hữu.

- **Luật mới**: Mỗi mã DO chỉ được phép tồn tại một bản ghi active trên toàn bộ lịch sử, không phân biệt QR, MCH, số kiện, STT kiện, vị trí, người thao tác, ngày hoặc Ghi chú; cùng DO dù nhập trên hai PDA đồng thời chỉ một lưu thành công. So sánh giá trị do_code đã qua định dạng hợp lệ hiện có, không dựa vào dữ liệu GSheet. Nếu xóa vật lý bản ghi, DO được phép ghi mới. Khi sửa bản ghi giữ DO cũ, thao tác sửa vẫn được chấp nhận; đổi sang DO đang thuộc bản ghi khác trả 409.
- **Triển khai**: D172 isolated InventoryCore, SQL index trên do_code/deleted và so trùng nguyên tử bên trong giao dịch POST/PATCH hiện có. Nếu trùng, trả HTTP 409 **DUPLICATE_RECORD** nhằm tương thích chính xác với trình xử lý lỗi sẵn có trên APK v8; không lưu Core, không tạo outbox/Google Sheets write hay audit thao tác lưu. Không sửa source APK, không trigger OTA, không tạo endpoint DO preflight, không tăng request GET khi quét hoặc nhập DO. Giữ mã thao tác idempotency.
- **Giới hạn giao diện v8**: người dùng vẫn quét và chỉnh sửa form bình thường; chỉ được thông báo từ chối sau khi bấm **LƯU GHI NHẬN**, không thể chặn ngay lúc quét nếu không phát hành APK mới. Vì giữ nguyên APK v8, câu chữ hiện hữu “Bản ghi trùng hoàn toàn” vẫn có thể xuất hiện dù cơ sở từ chối mới chỉ là DO; không tuyên bố đây là thông báo chính xác theo nghiệp vụ cho tới khi Owner cho cập nhật APK.
- **Nguồn dữ liệu, usage, hồi quy**: Ghi nhận Rớt A:K, Ghi chú cột K, E041 bo viền, đồng bộ ACK, Android local draft, role/auth, Agent/Inventory, D170/D171, legacy Stable không đổi. Truy vấn index bổ sung trong transaction đang có, không thêm request Cloud/Sheet. Không chỉnh sửa hoặc xóa trùng lịch sử cũ. D172 vẫn FIELD/OWNER PASS=false; cần kiểm thử thực tế DO trùng và DO mới sau Worker release.

## D172-E045 — PENDING/HOLD và phân vùng sửa lỗi độc lập (Owner 23/10/2026)

Owner yêu cầu giữ D172 như một khu vực sửa lỗi/phát hành độc lập, không chặn D173 sau khi D170/D171 đóng giới hạn. `OBPP v8` và Cloud Worker E044 hiện đã phát hành về mặt kỹ thuật; D172 không được xem Owner/FIELD PASS vì chưa nghiệm thu trên PDA. Trạng thái `PENDING/HOLD` không thu hồi khả năng sửa lỗi theo D172 riêng; mọi sửa lỗi tương lai vẫn cần Owner duyệt đúng phạm vi, branch → PR → authority/continuity + CI → release receipt mới → field.

Phân vùng logic: source `obpp1291/`, `service/src/obpp1291-*.ts`, `/api/obpp1291/*`, tables `obpp_*`, Sheet Ghi nhận Rớt A:K, signed `obpp1291-v*` và `obpp1291-latest` **chỉ D172 quản lý**. Báo hàng/D173 không được sửa source/API/table/Sheets/tệp ký D172; D172 cũng không tự sửa Android Inventory, Agent, Web, Firestore Rules hay SKU/shortage. Một Worker/InventoryCore/Firebase Auth tồn tại chung nên không có isolation vật lý; mọi thay đổi index/dispatch/auth/shared bindings hoặc release Worker phải kiểm thử và xác minh cả hai hợp đồng, bảo vệ dữ liệu và session từng mô hình. Không mở Worker/DO/Firebase mới để giả lập tách riêng, không đụng Stable. Document scope: `docs/D173_CARRYOVER_FROM_D170_D171_2026-10-23.md`.


## D172-E047 — Chỉ ghi/sửa/xóa trong vùng nghiệp vụ từng tab (Owner 24/10/2026; CODE ONLY)

**Phê duyệt phạm vi:** Owner yêu cầu xử lý dòng ghi liền sau dữ liệu A:K, không xét dữ liệu M:N hoặc cột phụ, mở rộng bắt buộc tới tất cả tab trong cùng Sheet riêng D172. Đây là phê duyệt *sửa code và kiểm thử* của Worker Sheets Writer, không phải lệnh merge/deploy/di chuyển bản ghi hiện hữu hay đóng D172. Signed OBPP Android v8 giữ nguyên; D172 luôn PENDING/HOLD.

| Tab | Cột Core quản lý | Cột ngoài nghiệp vụ phải bảo toàn |
| --- | --- | --- |
| Ghi nhận Rớt | A:K (11 cột, K = Ghi chú) | L:... (bao gồm M:N hiện có) |
| Vị trí | A:E (5 cột) | F:... |
| Nhật ký thao tác | A:G (7 cột) | H:... |

**Hợp đồng writer:** Chỉ số dòng đích của bản ghi **mới** là 1 + dòng cuối có bất kỳ giá trị nào trong vùng nghiệp vụ của tab, tối thiểu sau hàng tiêu đề 1. Dòng có dữ liệu bất thường nhưng không nhận diện ID vẫn được xem là đã sử dụng để tránh ghi đè. Đọc/căn theo cột vật lý A (không theo cột đang hiện khi ẩn A). Sử dụng `batchUpdate.updateCells` với tọa độ hàng/cột vật lý bắt đầu A, đủ đúng 11/5/7 CellData; **không** dùng `appendCells` xét last row toàn sheet, không dùng `values.append`. Ghi cập nhật giữ nguyên đúng hàng và chỉ vùng cột tương ứng. Bản ghi mới luôn xếp sau dòng nghiệp vụ cuối; KHÔNG tự ý dồn các dòng trống lịch sử nằm giữa các bản ghi.

**Hợp đồng xóa:** `deleteRange` `shiftDimension:"ROWS"` trong đúng `startColumnIndex:0,endColumnIndex:11|5|7`. Không `deleteDimension` toàn hàng vì làm dịch dữ liệu phụ. Không xóa tiêu đề; giữ idempotent delete-intent và quét lại chỉ số sau xóa. Nếu cần mở rộng số hàng (đã chạm `gridProperties.rowCount`), chỉ `appendDimension ROWS` thêm hàng lưới trống cùng `batchUpdate`; không chèn dịch dữ liệu, không sửa giá trị hay định dạng vùng ngoài nghiệp vụ.

**SLA/quan sát:** Không thêm cron, Apps Script, Worker/DO/Firebase nguồn mới hay request định kỳ. Dùng sẵn Sheet A:K/A:E/A:G read+metadata, giao dịch Google batchUpdate và Core outbox/lease/ACK/retry. Cần CI mocked fixture cột phụ sâu hơn cột nghiệp vụ, ghi nhiều bản ghi, 429/503, hai PDA/concurrent drain, cập nhật/xóa, ô lẻ không có ID, A ẩn, notes, row borders và grid capacity; chạy hồi quy shared Inventory Worker trước merge. API quota và field chỉ kết luận sau release thực tế được Owner cho phép.

**Dữ liệu đang chạy:** Các dòng trống lịch sử như A:K 37–38 sẽ không tự dời/đè vào; bản ghi 39–40 được giữ nguyên. Nếu sau này cần sắp lại, bắt buộc snapshot đúng cột nghiệp vụ, bảo toàn L:..., khôi phục/đối soát riêng có Owner đồng ý. Không ghi thử bản ghi giả vào Google Sheet Production. D172 FIELD/OWNER PASS vẫn false.


## D172-E048 — Cổng phát hành Worker riêng sau Owner xác nhận M:N độc lập

Owner 24/10/2026 yêu cầu phát hành đúng E047; M:N là bảng độc lập. Đây là **phê duyệt Worker-only có điều kiện CI**, không cấp quyền thay đổi cột phụ và không cấp phép phát hành signed OBPP APK mới. Receipt `ops/d172-release-authorization.json#e048_business_range_worker_release` chỉ được vận dụng khi pinned reviewed code SHA là ancestor của protected `main`, mọi protected-diff đúng allowlist, có marker `D172-E048_WORKER_ONLY:` và GitHub Actions trigger từ `push main`. Worker phải xác thực exact source SHA và /api/obpp1291/status. Field/Owner PASS vẫn false; D172 độc lập PENDING/HOLD.

Quy tắc ghi mới không xóa lỗ trống lịch sử giữa các bản ghi hiện có; xóa record trong A:K/A:E chỉ dịch các ô nghiệp vụ bên dưới, không đụng vùng phụ. Các cột phụ L:N/F.../H... giữ nguyên tọa độ vật lý. Bắt buộc cùng PR kiểm thử chịu lỗi, Google ACK/retry, authorization, Inventory shared Worker, workflow bỏ qua signed OBPP khi deploy Worker-only, không đặt giá trị dữ liệu thật vào repo public.


## D172-E051 — Worker E048 đã phát hành đúng SHA, chờ FIELD (25/10/2026)

- CI history repair độc lập PR #722 PASS/merge `577b89c6fd4445697d102dd6721c0b81fb9c27c7`; D172-E048 PR #723 PASS/merge `2be4eb0a1d27dec83861b16f58b234dfa9c2b606`.
- Existing Worker GitHub Actions `40116898290` COMPLETED SUCCESS; release guard `D172_E048_OWNER_PINNED_THREE_TAB_WORKER_ONLY_PASS`, official+legacy same SHA, `/health` HTTP200/missing binding=0/storage healthy. Signed OBPP APK run `40116898377` SKIPPED theo thiết kế.
- Private registered Sheet đã được đọc lại **không ghi/xóa** sau rollout: A:K hàng 39–40 giữ nguyên, vùng phụ M:N 37–38 giữ nguyên, gap 37–38 trong A:K chưa tự sửa. Không coi read-only proof là PDA FIELD PASS. Owner hoặc nghiệp vụ thực tế phải chứng minh bản ghi mới được append sát dòng nghiệp vụ cuối và xóa giữa chỉ dịch đúng các cột nghiệp vụ.
- Ba tab hiện được giới hạn: Ghi nhận Rớt A:K, Vị trí A:E, Nhật ký thao tác A:G; không đụng các cột phụ hoặc tab khác. D172 tiếp tục `PENDING/HOLD`, FIELD/OWNER PASS=false; Android v8, Stable, Báo hàng/D173 giữ nguyên.

## D172-E057 — Local-first history and bounded 100-row delete (Owner 09/11/2026)

Owner explicitly approved `triển khai phát hành` after confirming repair of the 100-item HTTP 413 blocker and local-first all-record persistence. D172 remains independent PENDING/HOLD after technical release, with separate real PDA FIELD/OWNER verification.

- InventoryCore SQLite is authoritative for every business create, edit and delete; no offline business outbox or fake offline save/delete is introduced.
- Authenticated Core history uses stable snapshot/keyset pages of at most 100, sorted by `created_at DESC,id DESC`; first page provides `baseline_seq`, `snapshot_at`, `total_count`. Continue pages with returned cursor/snapshot and resume after process interruption.
- A dedicated append-only `obpp_record_changes` SQLite log records UPSERT snapshots and DELETE tombstones atomically, including eventual Google Sheet ACK updates; authorized PDA consumes ordered deltas rather than repeatedly downloading latest 100. The private local SQLite history is keyed by authenticated OBPP user identity, contains no password/token and persists across restarts; all available Core history is ingested, even if only 100 rows are displayed per page.
- Local UI/search works on the stored full history, with a clear incomplete-hydration warning. A 100-row `Chọn trang đang xem` deletes exactly selected visible rows; hidden pages are not silently deleted. The existing Core revision-checked bulk mutation remains atomic and idempotent. Only the OBPP bulk-delete endpoint increases Worker body cap to 16KiB; all other OBPP business routes remain at 4KiB. On error, no deletion success is asserted.
- Core-ACK deletion removes the local records; Google mirror remains asynchronous via existing outbox and respects A:K/A:E/A:G business ranges and auxiliary cells. No new Provider, signed Inventory APK/Agent/Web release, Firebase Rules or Stable mutation.
- Validate 100/101/350/1000, stale revision/409, 413, concurrent devices, partial hydration/restart, delta tombstones, account switch, offline read/reconnect, Worker/Inventory cross-regression. CODE/CI/RELEASE/FIELD/OWNER distinct; no field completion inference.

## D172-E061 — Đăng nhập Android và thông báo OTP (09/11/2026)
- Sau khi POST /api/obpp1291/session/login thành công, đã kiểm tra token + role + cache_owner, APK phải hiển thị màn hình nghiệp vụ ngay; tải vị trí và lịch sử Cloud sau đó chạy bất đồng bộ, không được làm điều kiện điều hướng.
- Đối với nút Lấy mã đăng nhập, HTTP409 CODE_PENDING_UNTIL_CONSUMED thông báo đang có OTP chưa sử dụng, hướng dẫn dùng OTP trong email quản trị; không báo nhầm xung đột dữ liệu. Các HTTP409 nghiệp vụ sửa/xóa dữ liệu vẫn giữ cách xử lý hiện hành.
- OTP/role/Firebase/phiên độc lập vẫn xác thực tại Worker; không tự đổi chính sách mã một lần, không cho đăng nhập khi backend trả lỗi. E061 chỉ sửa APK độc lập, không thay backend/Sheet/Báo hàng; yêu cầu CI + ký số OTA + Owner PDA FIELD riêng. D172 PENDING/HOLD.

## D172-E065 — Xóa toàn bộ, tiến độ thật và đổi tên vị trí (Owner 28/12/2026)

Owner approved the following isolated D172-only scope (no D173/PDA/Web/Agent/Stable mutation):

- **Xóa toàn bộ Ghi nhận Rớt:** Owner xác nhận 2 bước trong app rồi gọi `POST /api/obpp1291/records/bulk-delete-all` với chỉ `operation_id`. Trong một transaction Core: đếm bản ghi active, ghi đúng một audit `DELETE_ALL` kèm số lượng, ghi DELETE delta cho từng bản ghi, tạo đúng một outbox event `RECORD_CLEAR`. Không tạo/xóa từng event rời rạc. Google Sheet dùng đúng một `deleteRange` trên vùng nghiệp vụ A2:K của tab Ghi nhận Rớt, giữ header, vùng phụ L:N và các tab khác; đọc lại xác minh không còn bản ghi nghiệp vụ trước khi ACK. App chỉ xóa SQLite local sau khi Core ACK; lỗi/offline không được báo xong giả.
- **Khóa đồng bộ khi clear-all:** Bảng `obpp_delete_ops(op_id, kind ALL/SELECTED, total, done, status PENDING/SYNCING/DONE/ERROR, retry_at)` là nguồn tiến độ. `GET /api/obpp1291/deletions/status?op_id=...` và `GET /api/obpp1291/deletions/active` chỉ đọc Core, không gọi Google. Khi clear-all đang PENDING/SYNCING/ERROR, server từ chối tạo bản ghi mới bằng HTTP409 `SHEET_CLEAR_PENDING`; app khóa scan/save và hiển thị dialog tiến độ không thể hủy (“Đã xóa trên Cloud N bản ghi”, “Đang xóa toàn bộ trên Google Sheet…”, chỉ đổi “Đã xóa xong trên Cloud và Google Sheet” khi DONE). Trạng thái được giữ qua restart/login; lỗi Google hiển thị “Google Sheet chưa xóa xong — đang thử lại” và nút “Thử lại đồng bộ”, không giả DONE; cron 5 phút vẫn tiếp tục retry.
- **Xóa bản ghi đã chọn:** outbox DELETE liên kết `obpp_delete_ops` kind SELECTED; app hiển thị thanh tiến độ “Đang xóa trên Google Sheet: x/y” theo số ACK thực, khóa nút xóa đến khi DONE; lỗi đổi sang retry, scanning không bị khóa. Single delete cũng dùng cùng op tiến độ.
- **Tăng tốc sync:** một lần gọi drain claim tối đa 100 event (không lặp claim trong cùng invocation), gom tối đa 100 bản ghi cùng loại vào một `batchUpdate`; phần dư giữ nguyên trong outbox cho invocation/cron sau, ưu tiên `RECORD_CLEAR` rồi bản ghi nghiệp vụ.
- **Đổi tên vị trí có cascade:** `GET /api/obpp1291/locations/:code/usage` trả revision và số bản ghi active. App hiện hai cảnh báo tuần tự (mã cũ → mã mới, số bản ghi bị ảnh hưởng) trước khi PATCH. PATCH kiểm tra `expected_revision`, mã mới hợp lệ, không trùng; giữ nguyên `sheet_key`; cập nhật toàn bộ bản ghi cũ→mới với revision/tăng updated_at/actor/sync_status PENDING, sinh RECORD event + change journal, trả `updated_record_count`. Audit `LOCATION_RENAME` ghi số bản ghi. Client cũ không gửi `expected_revision` mà vị trí còn bản ghi bị HTTP409 `LOCATION_RENAME_REQUIRES_APP_UPDATE`; vị trí rỗng vẫn đổi tên bình thường.
- **Cảnh báo DO trùng:** HTTP409 `DUPLICATE_RECORD` trả thêm `do_code` và `duplicate_count` (số lịch sử audit CREATE/CREATE_DUPLICATE_CONFIRMED, ít nhất bằng số bản ghi active). App hiển thị đúng: “DO <DO code> đã từng ghi nhận rớt : <count> lần? Hãy thông báo ngay cho chuyên viên để xử lí.” với nút `Ghi nhận rớt` (gửi lại cùng `operation_id` kèm `allow_duplicate_do`) và `Bỏ qua` (đóng, không tạo). Áp dụng cho cả create và edit.
- **Release gate:** Owner approval is receipt-pinned and only authorizes existing Worker + signed standalone OBPP APK v13 from the exact reviewed source plus release-metadata-only commits; protected merge marker `D172-E065_RELEASE:`, exact workflow dispatch confirmation, health/status and signed artifact readback remain mandatory. FIELD/OWNER PASS is not inferred; D172 remains PENDING/HOLD and Stable remains OWNER-GATED.

## D172-E066 — Tự đảm bảo schema OBPP cô lập trên Worker (Owner 29/12/2026; Worker-only)

- **Bối cảnh:** Sau khi phát hành D172-E065, DB `InventoryCore` Production đã thỏa fast-path `service/src/core.ts::isExistingSchemaReady()` nên bỏ qua `initializeObppSchema()`, làm thiếu bảng `obpp_delete_ops`, cột `obpp_outbox.op_id` và 3 index mới → app v13 dính HTTP 500 `OBPP_REQUEST_FAILED`.
- **Hợp đồng tự đảm bảo schema (`service/src/obpp1291-core.ts`):** Trước mọi route nghiệp vụ/đồng bộ đã xác thực trong `handleObppCoreRequest()`, gọi `ensureObppSchema(state)` dùng cache RAM `WeakSet<DurableObjectState>`:
  - Mỗi vòng đời DO isolate kiểm tra read-only `isObppSchemaReady(state)` tối đa 1 lần (đủ bảng, cột additive, index và 3 khóa `obpp_migrations`).
  - Nếu thiếu, chạy `initializeObppSchema(state)` đúng 1 lần (additive/idempotent, bảo toàn toàn bộ dữ liệu hiện có), rồi cache trong `WeakSet` để các request sau tốn 0 truy vấn metadata.
  - Lỗi lưu trữ nghiêm trọng (`SQLITE_NOMEM`/`CORRUPT`/`IOERR`/`FULL`) fail-closed, không bị che khuất.
- **Ranh giới:** Chỉ hotfix Worker hiện hữu (`D172-E066_WORKER_ONLY:`), không sửa `service/src/core.ts`, không phát hành lại APK `obpp1291-v13`, không đụng D173/Web/Agent/Stable. FIELD/OWNER PASS vẫn riêng biệt và D172 giữ `PENDING/HOLD`.
