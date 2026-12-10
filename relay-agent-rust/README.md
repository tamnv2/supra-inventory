# SUPRA Inventory Agent Rust 2.0.0

**Trạng thái: bản ứng viên tích hợp nội bộ D173, chưa phát hành.** Không sử dụng để vận hành khi release gate còn HOLD. Không thay thế Agent C# v195 hoặc tự chuyển Stable. D172 là ứng dụng độc lập, không thuộc bộ cài này.

## Nền tảng và phạm vi

Windows x64; Agent native Rust và WebView2 Host native riêng, Fixed Version Runtime đã xác minh. Nghiệp vụ Báo hàng / Confirm / SKU, đăng nhập và phân vai theo cơ chế D173 đang được đối chiếu với C# v195. Kiểm tra tiến độ trong [PARITY_CHECKLIST.md](PARITY_CHECKLIST.md). Không diễn giải Native CI PASS thành FIELD hoặc OWNER PASS.

## Build và kiểm tra ứng viên

Tại thư mục `relay-agent-rust`, dùng toolchain trong `rust-toolchain.toml`, trên Windows x64:

- `cargo test --locked`
- `cargo build --locked --release --bin supra-agent-rust`
- Trong thư mục `host`: `cargo test --locked` và `cargo build --locked --release --bin supra-agent-webview2-host-rust`.

Native CI trên GitHub thực hiện core, DOM syntax, Host, package smoke và candidate evidence. Không sử dụng binary CI như bản cài chính thức.

## Bộ cài chính thức (chỉ sau khi được phát hành)

Bộ phát hành độc lập sử dụng tag `relay-agent-rust-v2.0.0`, kênh `agent-rust-v2`, ba tài sản `supra-agent-setup.exe`, `agent-rust-payload.zip`, `agent-rust-latest.json`. Chỉ sử dụng tài sản từ Releases của repo này sau khi đúng SHA nguồn, checksum, chữ ký và release gate đã được xác minh. Không tải từ kênh C# hoặc bỏ qua xác minh. Không chạy script ký/phát hành thủ công để vượt gate.

Bộ cài đặt trong `%LOCALAPPDATA%\SUPRA Inventory Agent Rust v2`; App, Runtime và Data tách riêng với C# v195. Không sao chép session, token, cấu hình hay WebView2 profile C# sang Rust. Không xóa thư mục C# khi cài/cập nhật Rust. Khi bản phát hành hợp lệ đã sẵn sàng, đặt setup và payload tương ứng cùng thư mục, chạy setup và đăng nhập Agent/WMS theo UI; không chia sẻ thông tin xác thực, không đưa log thô lên repo public. Phiên WMS và Agent là các phiên riêng. Đóng/mở hoặc cập nhật phải dùng chức năng của bản Rust, không dùng OTA C#.

Nếu bộ cài, chữ ký, quyền truy cập, phiên, mạng hoặc kết quả nghiệp vụ không xác minh được, dừng sử dụng bản ứng viên và báo Owner. Giữ bản đang vận hành; không tự sửa firewall, proxy, credential hoặc cấu hình mạng doanh nghiệp. Mọi thử nghiệm thực tế phải đúng phạm vi được duyệt.

## Kiểm soát phát hành

`tools/stage-signed-package.ps1` yêu cầu exact clean source, khóa ký bảo vệ, runtime đúng digest và parity gate; chỉ tạo distribution được ký. `tools/publish-initial-release.ps1` chỉ chạy trên main được bảo vệ sau các gate. Stable và OWNER PASS vẫn thuộc Owner. Xem tài liệu authority và continuity tại thư mục ops/docs của repo.
