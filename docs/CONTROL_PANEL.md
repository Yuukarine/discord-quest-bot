# Control panel Discord-native trong DM

Không phải dashboard web/Figma. Đây là embed + buttons + modal + confirmation thực sự trong Discord.

```text
┌ Bot Control Panel · Chủ bot ─────────────────────────────────┐
│ Người quản lí: danh sách ID được owner cấp                  │
│ Quota: 1.000 AI/ngày/server; owner/manager không tính lượt   │
│ DM: owner và manager; user thường không được dùng           │
│ AI/Guard: tình trạng chọn model; không hiện key             │
│ Delta Force: chờ API                                        │
├─────────────────────────────────────────────────────────────┤
│ [Làm mới / Danh sách]  [Cấp quản lí]  [Thu hồi quyền]         │
└─────────────────────────────────────────────────────────────┘
```

1. Đặt Discord user ID của chủ bot vào secret `BOT_OWNER_IDS` (comma-separated nếu có nhiều owner).
2. Chỉ sau xác nhận vận hành: apply migrations đầy đủ 0001–0009, deploy staging và chạy Gateway. DM bot với `panel`.
   Hoặc đăng ký global commands rồi dùng `/panel` (guild commands không xuất hiện trong DM).
3. Bấm **Cấp quản lí**, nhập **user ID**, không phải tên hiển thị/tên role, kiểm tra đúng ID trên màn xác nhận.
4. Modal tạo pending trong D1: nonce ngẫu nhiên 128 bit, bound đúng owner, hết hạn **120 giây**. Bấm **Xác nhận** mới ghi `bot_managers`; modal submit không cấp quyền. Nút **Huỷ** vô hiệu pending; nút cũ không thể dùng lại sau huỷ/thành công/hết hạn.
5. Thu hồi tương tự. Quyền thay đổi có hiệu lực từ lần kiểm tra tiếp theo; queued DM của người đã bị thu hồi bị huỷ trước khi gọi AI.

## Phạm vi quyền

- Owner là cấu hình vận hành, không thể cấp/thu hồi owner bằng panel.
- Quản lí là cấp toàn bot: được chat DM, miễn quota tất cả server, `/status`.
- Quản lí không được mở panel, cấp thêm quản lí, đổi model/key/safety hay quản trị server tự động.
- `/automod` và `/moderate` là bộ điều khiển **trong server riêng biệt**, không nằm trong DM panel. Owner/manager muốn dùng phải đồng thời có quyền Discord thích hợp tại server đó và bot cũng phải đủ quyền; xem `MODERATION.md`.
- Administrator/Manage Server/Moderate Members trong Discord vẫn chỉ là user thường đối với quyền bot nếu owner chưa cấp.
- User thường chat trong server, dùng `/profile`, `/quota`, `/ping`; không DM.
- Server/channel có relaxed safety chỉ do owner cấu hình trong deployment, không tự nâng cấp từ rank.

## Kiểm soát bảo mật

Từng interaction đều kiểm chữ ký Discord; từng nút/modal/xác nhận đều kiểm owner ID và bắt buộc DM ở backend.
Không tin quyền client, tên role, nội dung AI hoặc custom_id do người dùng tự gõ.
SQL bind tham số; mutation quyền, audit và consume nonce ghi cùng D1 batch atomic. Nonce không nhúng action/target vào nút; backend lấy tham số từ D1, kiểm owner+expiry lại. Xác nhận legacy trực tiếp theo user ID bị từ chối; owner khác không dùng pending của bạn. Không tự thực thi code/SQL từ AI.
Bật Developer Mode trong Discord để Copy User ID. Cấp sai ID có thể cấp toàn bot cho nhầm tài khoản: phải xác nhận kỹ.

Panel liệt kê 25 ID người quản lí gần nhất dạng văn bản (không ping), nằm trong giới hạn 1.024 ký tự mỗi embed field; danh sách đầy đủ nằm trong D1. Chưa có phân trang/đổi key qua UI.
Không gửi API key vào panel. Đây là ranh giới cố ý, không phải một nút “tắt bảo mật”.

Nếu database hoặc bước hiển thị gặp lỗi sau thao tác, panel không tuyên bố rằng quyền chắc chắn chưa đổi: mở lại panel để kiểm tra trước khi thử lại. `/ready` kiểm tra cả schema quyền, audit và quota. Backend từ chối payload DM có `member` hay payload server có `user` trực tiếp mâu thuẫn với ngữ cảnh Discord.

## Trạng thái triển khai

Panel có mã nguồn và regression tests local; chưa xác minh bằng bot/account thật. Mở tài liệu này không có nghĩa migrations đã được apply remote hay commands đã đăng ký. Gateway đã chuyển sang discord.js, nhưng DM permission vẫn do Worker quyết định. Không đưa token/key vào modal để thử panel.

## Hội thoại và điều khiển AI bổ sung

Owner panel có thêm **Điều khiển AI** (pause/resume toàn bot, phải xác nhận trong DM) và **Dashboard server** (metadata recent48h phân trang). Các nút manager grant/revoke vẫn chỉ owner.

`/settings` là panel **trong server** riêng cho owner/appointed manager, chỉ cấu hình AI/memory/channel/shared-context/vision/code-as-file (có thêm Discord Native Channel Select `type: 8`); không cấp quyền manager. `/dashboard` trong server kiểm tra quyền `view_dashboard` và `allowed_scopes`. Memory cá nhân cần cả guild cho phép và user opt-in, TTL 24h; xem `CONVERSATIONS.md`.

## Nâng cấp Panel 7 Tab & Phân quyền chi tiết cho Manager (Migration `0012`)

- **Owner DM Panel (`/panel` hoặc DM `panel`)** mở rộng điều hướng **7 Tab** qua String Select Menu (`overview`, `managers`, `servers`, `policy`, `audit`, `broadcast`, `telegram`), giữ nguyên hàng nút legacy (`panel:refresh`, `panel:grant`, `panel:revoke`).
- **12 quyền nguyên tử (Capabilities)** cho từng Manager lưu trong `bot_manager_profiles` (kèm 4 Preset `observer`, `operator`, `moderator`, `custom`), **phạm vi Server/Nhóm** (`allowed_scopes`: `*` hoặc tối đa 25 Guild/Telegram ID), và **Trần quyền toàn cục (`manager_policy_ceiling`)** trong `bot_global_policy`.
- **Delegated Manager Panel (`/admin-panel` hoặc DM `admin-panel`)**: chỉ hiển thị các tab và nút mà Manager hiện tại thực sự có quyền (`effective = profile.capabilities ∩ ceiling` & kiểm `allowed_scopes`). Backend luôn kiểm tra lại `hasCapability(...)` khi thực thi.
- **Thao tác nhạy cảm luôn qua Preview + Confirm 120s** (`bot_panel_actions`, single-use, actor-bound) và ghi audit metadata-only vào `bot_panel_audit`: Broadcast (`allowed_mentions: { parse: [] }`; `all` chỉ dành cho Owner), dọn tin nhắn của chính bot (`cleanBotMessages`, tối đa 50 tin do bot gửi), chỉnh quota override (`1..2000`), và chặn/bỏ chặn server (chỉ Owner).
- Manager được cấp `emergency_pause_global` có thể xác nhận tạm dừng khẩn cấp toàn bot (`/ai-control`), nhưng **chỉ Owner** mới được bật lại (`resume`).

