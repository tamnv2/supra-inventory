# Nhật ký R2 7 tab — BETA LIVE (2027-01-02)

PR #1112 đã merge và Beta đã phát hành bằng workflow chính thức. Đây là RELEASE PASS (kỹ thuật),
không phải FIELD PASS hay OWNER PASS.

## Bằng chứng

| Hạng mục | Giá trị |
| --- | --- |
| PR | #1112, head cuối `91e500b6c3a39f22cb746475b248bb8d19c718de` |
| Merge commit (main) | `3f5d79aa8f07452b88769dfa0bbe64e1d811be12` |
| Required checks trên head cuối | authority PASS, continuity PASS |
| Code-scope checks | web-service PASS, log-only-source PASS, scope-and-types PASS, check PASS, source-only PASS, source-contract PASS |
| Deploy run | 53230816246, job `deploy-private-r2-log-beta` success, bước "Read back Worker and private bucket" success |
| Owner marker | `DUYET SUPRA R2 LOG BETA 3f5d79aa8f07452b88769dfa0bbe64e1d811be12` (theo `ops/r2-log-beta-release-authorization.json`) |
| /health | `status=ok`, `environment=beta`, `source_commit=3f5d79aa…`, `schema 17/17`, `operational_v2 7/7`, `missing_bindings=[]` |
| Bundle | `https://inventory.supra.cc.cd/` tải `/assets/index-DcBZ2nST.js` (bản cũ `index-D3N-GgGi.js` còn 200 nhưng không còn được HTML tham chiếu) |
| Route mới trên live | `GET /api/ai/r2-logs` → 401 `AI_LOG_TOKEN_REQUIRED`; `GET /api/root/r2-logs/ai-grants` → 401 `AUTH_REQUIRED` |

Bundle live có: `export-journal-logs`, `refresh-journal-logs`, `journal-prev`, `journal-next`,
`journal-ai-title`, `ai-grant-form`, `ai-grant-copy-token`, `ai-grant-revoke`, `ai-grant-rotate`,
`/api/root/r2-logs/ai-grant`; và **không** còn `export-root-r2-logs`, `root-r2-log-title` của bản cũ.

## Lần đẩy đầu tiên đỏ, nguyên nhân và cách xử lý

Run 53230570046 (dispatch đầu tiên) đỏ ở bước readback vì health còn trả `source_commit` cũ ngay sau khi
wrangler báo deploy xong. Không phải cache trình duyệt và không phải lỗi marker: cùng SHA đó, dispatch lại
(run 53230816246) readback PASS và health trả đúng SHA. Kết luận: độ trễ lan truyền của Worker sau upload,
cần dispatch lại (idempotent) thay vì sửa gate/marker.

## Còn mở

- Chưa nghiệm thu thiết bị: không có phiên ROOT live nên chưa bấm thử 7 tab, chưa cấp khóa AI thật,
  chưa kiểm ZIP >31 ngày/>2.000 bản ghi trên dữ liệu thật.
- Giờ nghỉ 00:00–05:00 cho Web/Báo hàng/Launcher/Agent/Worker checkpoint và xử lý 429 cho các sender
  còn lại chưa nằm trong thay đổi này.
- `tests/d173-e034-release-gate.test.mjs:53` đỏ giống hệt trên base `b416607e` (đã chạy lại trên worktree main).
- 9 job đỏ không bắt buộc của PR là bộ lỗi thường trực của workstream này (gate theo tên nhánh/E127/E551),
  không phải hồi quy của thay đổi này và không được làm yếu bằng cách sửa allowlist.