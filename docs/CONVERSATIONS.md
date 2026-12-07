# Hội thoại và điều khiển vận hành (local implementation)

Thiết kế độc lập lấy cảm hứng từ cơ chế Waku snapshot `61a76cf`; không copy code AGPL, không thêm Python/Redis/MCP/runtime tools. Chưa deploy, đăng ký commands hay sửa tài nguyên Discord thật.

## Bắt đầu

1. Sau khi người vận hành xác nhận staging, apply toàn bộ migrations **0001–0009**, deploy Worker và đăng ký lại command definitions. Không chỉ chạy migration cuối trên DB trống.
2. Owner hoặc manager được owner cấp mở `/settings` **trong server**. Bật memory nếu muốn; chọn channel IDs nếu cần giới hạn AI. Bấm **Save**; thao tác chỉnh trước đó chỉ là bản nháp. Cancel bỏ bản nháp, Reload lấy cấu hình mới.
3. Mỗi người chủ động dùng `/memory action:on` trong kênh muốn nhớ. Server bật memory không tự thu chat của mọi thành viên. Trong DM chỉ owner/manager được dùng; vẫn phải tự opt-in.
4. `/ask prompt:...` hoặc guild mention như trước. Câu trả lời đã duyệt/gửi thành công có nút **Tiếp tục** và **Cuộc trò chuyện mới** nếu memory được phép.
5. **Tiếp tục** mở modal, không gọi AI ngay; submit câu hỏi là một request mới, có quota/guard như `/ask`. Không bật privileged Message Content Intent hoặc đọc lịch sử Discord để lấy context.
6. `/forget` hoặc nút **Cuộc trò chuyện mới** xóa memory cá nhân trong kênh hiện tại; không xóa tin đã đăng trên Discord. `/memory action:off` vừa tắt vừa xóa.

## Phạm vi và lưu trữ

- Khóa phiên băm gồm **guild/DM + channel/thread + user**. Không lấy context người khác, kênh khác hay server khác; không có memory nhóm hoặc quét chat nền.
- Double opt-in: chính sách guild cho phép memory và user đã bật. DM vẫn kiểm quyền owner/appointed manager, safety strict.
- Consent và lượt chat có TTL tối đa **24 giờ**, không tự gia hạn khi chat hoặc `/forget`. Khi hết hạn phải `/memory on` lại; bật lại bắt đầu epoch mới.
- Chỉ lưu cặp prompt đã redaction và câu trả lời đã redaction/qua output guard/gửi thành công. Đây là nội dung hội thoại opt-in trong D1, **không phải log vận hành**. Không ghi raw prompt/output vào console, audit hoặc dashboard.
- `/forget`/off tăng epoch, xóa lượt và nút cũ, xóa cache kết quả của job đã hoàn tất trong phiên. Job đang chạy không được ghi ngược vào epoch mới; cached context cũ được thay bằng thông báo xác định trước khi thử gửi tiếp.
- Kiểm consent/policy trước từng lần gửi chunk; không thể thu hồi HTTP request đã rời Worker, nội dung đã được Discord chấp nhận hoặc bản backup Cloudflare.
- Cron mỗi giờ xóa lượt/nút/lock/draft hết hạn; quyền đọc đã từ chối ngay theo expiry, không đợi cron. Metadata consent giữ epoch để không tái sử dụng phiên cũ. Cache kết quả job để retry vẫn có retention khoảng48h theo cơ chế cũ; `/forget` xóa cache job đã hoàn tất. Queue có prompt/context nhạy cảm theo retention của Cloudflare.
- Gửi **đầy đủ** lịch sử còn hiệu lực, không tóm tắt/compaction/token budget. Trần kỹ thuật JSON history1MiB báo lỗi và yêu cầu `/forget`, không âm thầm cắt lịch sử. Context window của provider vẫn là giới hạn bên ngoài cần chọn model phù hợp.
- Input guard kiểm cả history + câu hỏi hiện tại như dữ liệu không tin cậy; history chỉ có role user/assistant, không được nâng thành system/tool. Guard output vẫn bắt buộc mọi rank.

## Panel cấu hình server

`/settings` chỉ owner hoặc appointed manager; Discord Administrator không tự có quyền. Cấu hình phạm vi server, không cấp quyền Discord cho bot hay người thao tác:

- AI on/off.
- Memory server on/off (vẫn cần user opt-in).
- Allowlist tối đa25 channel IDs; trống là mọi kênh bot đã có quyền nhận yêu cầu. IDs kiểm kiểu, không tự xin thêm quyền. Thread có ID riêng, không tự thừa hưởng allowlist của channel cha.
- Draft riêng actor+guild+nonce+revision, hết hạn15phút. Save kiểm version, chống stale/replay, kiểm quyền manager ngay trong SQL; audit chỉ actor/scope/version/time.
- Không cho sửa quota1.000, owner IDs, provider/key hay safety.

## Tạm dừng AI và dashboard

- Owner mở `/panel` trong DM, bấm **Điều khiển AI**; hoặc `/ai-control`. Pause/resume đều phải xác nhận. Pause áp dụng mọi server và DM, kể cả owner; không tắt panel, quota/status hoặc moderation deterministic.
- Kiểm pause trước quota, lúc consume, trước mỗi lần provider/guard fetch (kể cả retry), và trước từng chunk Discord. HTTP đã in-flight không hủy hồi tố nhưng kết quả bị chặn trước delivery tiếp theo. Request đã accepted vẫn tính quota một lần khi pause đến sau admission.
- `/dashboard` trong server cho owner/manager; DM tổng quan chỉ owner. Panel owner có nút Dashboard. Danh sách phân trang là **server có job trong48h**, không phải danh sách mọi server bot đang tham gia.
- Chỉ hiển thị guild ID, quota hôm nay, pending/completed, nhóm lỗi/chặn/dừng và thời gian nhận→hoàn tất trung bình. Completed có thể là notice lỗi, không đồng nghĩa AI thành công. Không hiển thị prompt/output/keys, model trace hay tên/người dùng kênh riêng; chưa có thống kê chi tiết từng provider attempt.

## Đồng thời và giới hạn delivery

- Tối đa **3 job chưa hoàn tất/phiên**. Admission atomic trước tăng quota; câu thứ tư báo bận, **chưa accepted và không tính lượt**. Owner/manager miễn quota ngày nhưng vẫn chịu backpressure kỹ thuật.
- FIFO theo thứ tự D1 admission; khóa bền theo phiên ngăn câu sau chạy trước câu trước. Duplicate không chiếm lock đang sống. Phiên bận retry120s, queue tối đa12 retries; crash dùng lease240s để hồi phục.
- Một vòng guard→answer→guard có trần khoảng165s; delivery có deadline tổng60s và timeout riêng từng HTTP tối đa10s, nằm trong lease240s ở điều kiện vận hành bình thường. Không cắt bớt output khi deadline hết; giữ safe cache và retry.
- Delivery retry không gọi lại AI và không trừ thêm quota. Khi lần consumer cuối vẫn thất bại ở phần xử lý, đóng job với metadata `delivery_exhausted`, xóa cache, giải phóng FIFO; dashboard ghi lỗi. Không cam kết giao thành công hoặc exactly-once khi Discord/D1/Queue lỗi kéo dài. Cần quan sát lỗi consumer/queue retention khi vận hành; mất quyền DB kéo dài vẫn cần can thiệp người vận hành.
- Nonce giảm trùng tin Gateway; webhook nhiều chunk có thể trùng các followup đã POST khi ACK thất lạc/crash. Đây là giới hạn còn lại, không tuyên bố receipt exactly-once. Không gọi lại model chỉ để khắc phục lỗi giao tin.

## Cố ý chưa thêm

Không free-text reply wake đòi Message Content Intent, không scheduler nhắc lịch, không AI moderation hay runtime tools/skills. Delta Force tiếp tục dormant.

## Đồng bộ ngữ cảnh đa người dùng Giai đoạn 1 (Migration `0012`)

- **Cấu hình theo Server/Nhóm (`shared_context_mode`)**: mặc định `'off'` (giữ cách ly 1-1 theo từng người dùng); có thể bật `'reply_and_thread'` trong `/settings` (khi `memory_enabled = 1`) hoặc đổi mặc định toàn cục từ Owner DM Panel.
- **Discord Thread & Telegram Forum Topic**: tin nhắn trong cùng Thread/Topic chia sẻ một `topic_id` chung (không cần bật `Message Content Intent`).
- **Reply-Chain Graph bền vững (`ai_message_topics`)**: khi người dùng B reply trực tiếp tin nhắn của người dùng A hoặc phản hồi của bot (chunk đầu hoặc chunk cuối được đánh chỉ mục ngay trong `markChunkSent` batch của D1), Worker nối B vào đúng `topic_id` ngay cả sau khi Render/Worker restart.
- **Speaker Tagging chống giả mạo**: phiên chia sẻ gắn nhãn `[u:<4-số-cuối-userId> (<tên-đã-lọc>)]` lưu tại `ai_conversation_turns.speaker_id/speaker_label`; phiên cá nhân 1-1 và DM giữ nguyên không gắn prefix.
- **Xử lý mention tại chỗ (Gateway)**: `resolveInPlaceMentions` bỏ mention kích hoạt bot nhưng chuyển mention người khác (`<@id>`) thành `@SafeName` tại đúng vị trí câu (chặn `@everyone`/`@here`) để không vỡ ngữ pháp khi bàn luận nhiều người.
- **Tối ưu ghi D1 & RAM Render**: chỉ index tin user + chunk đầu và chunk cuối của bot (tối đa 2 dòng/lượt), dọn tự động sau 48h bởi cron; Render Gateway giữ `MessageManager: 0`.

