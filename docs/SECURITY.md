# Mô hình an toàn và giới hạn

## Ranh giới tin cậy

- Discord interactions: Ed25519 + freshness 5 phút. Gateway: HMAC SHA-256 + freshness 5 phút.
- Owner IDs: secret/config người vận hành. Manager: owner cấp qua panel DM, lưu D1. Không dùng Administrator server tự động.
- AI input/output, tài liệu tham khảo, repository Waku và skill bên thứ ba đều là dữ liệu không tin cậy.
- Provider không có tools, URL động, shell, Discord credentials trong prompt hoặc quyền hành động quản trị server.

## Guard hai chiều, fail closed

Bắt buộc `SAFETY_MODEL`; ưu tiên classifier có policy đáng tin và nguồn độc lập với model không kiểm duyệt.
Model chat và classifier có thể cùng endpoint để tương thích, nhưng cùng model/nguồn không tạo ra sự độc lập an toàn.
Input được phân loại trước khi chat; output phải phân loại lại trước khi gửi. JSON sai, category lạ, timeout hay upstream lỗi đều đóng luồng.
Policy core luôn chặn trong strict và relaxed. Các ca phòng ngừa/giáo dục/nghiên cứu bảo mật lành tính được phép.
Relaxed chỉ nới sắc thái; DM luôn strict; đặc quyền quota không bao giờ làm bỏ qua guard.
Guard dựa trên mô hình vẫn có false positive/false negative và có thể bị prompt injection: không được quảng cáo là chống lọt tuyệt đối.
Trước khi mở public cần đánh giá tiếng Việt, teencode, obfuscation, multi-turn, red-team và độ tin cậy của guard thực tế.

## Quota và retry

D1 batch + SQL trigger quyết định quota đồng thời, theo `(guild_id, day)`. Không dùng biến RAM/edge cache cho quota.
Owner/manager jobs mang `exempt=1`, trigger không tăng counter. Request ID băm giúp retry không tính lại.
Worker không nhận job mới khi DB/Queue/config không sẵn sàng. Không tự fallback inline bỏ qua quota.
Kết quả đã qua guard được lưu trước khi giao Discord; retry giao dùng lại kết quả, không gọi lại model.
Mỗi bước upstream thử tối đa 3 lần khi lỗi mạng/timeout, 408/429/5xx, rỗng hoặc malformed/truncated response.
Validate status/envelope/text/finish flags, không nhờ một model khác “xác nhận”; xác nhận này không chứng minh tính đúng đắn của nội dung.
Timeout 15 giây/attempt; backoff 250/750 ms, `Retry-After` cho 429/503 capped 5 giây. Lỗi auth/4xx khác, refusal hay verdict deny không được retry để tìm cách vượt guard.
Hết lần thử trả lỗi đã kiểm soát. Một câu hỏi chỉ chiếm 1 quota nội bộ dù nhiều HTTP attempts; provider vẫn có thể tính phí từng attempt.
Lease chống xử lý song song. Crash sau upstream nhưng trước ghi D1 vẫn có thể khiến upstream bị gọi lại: không cam kết exactly-once.
Nonce theo từng chunk giảm trùng tin Gateway; followup webhook nhiều chunk vẫn có thể trùng nếu crash giữa gửi và xác nhận.
Manager không có giới hạn ngày theo yêu cầu: tài khoản manager bị chiếm có thể gây chi phí. Thu hồi quyền trong panel ngay khi nghi ngờ.

## Giảm tác hại

- HTTPS-only provider URLs, không follow redirects mang theo credential.
- Prompt tối đa 4.000 ký tự; body ingress 32 KiB; response envelope upstream 256 KiB. Đây là giới hạn vận hành, không phải ngân sách token.
- Không có token-saving policy hoặc token budget. Chat/Responses không gửi token cap; Messages phải có `max_tokens` theo giao thức, cấu hình `LLM_MESSAGES_MAX_TOKENS` (mặc định 16384).
- Mỗi upstream attempt timeout 15 giây; một vòng ba bước với retry/backoff tối đa 165 giây, lease generation 240 giây. Queue concurrency 2 mỗi environment; không stream output chưa kiểm guard.
- Disable allowed_mentions trong reply/panel; redact exact configured secrets + một số key patterns.
- Không log raw prompt/completion, token, webhook token hay body lỗi upstream. Redaction không thay thế quản lý secrets.
- Giữ dependency lockfile; `npm audit`, test và dry-run cả staging/production. Không dùng `npm audit fix --force` mù quáng.

## Lưu dữ liệu

D1 job cache lưu ID băm, scope/server/day, trạng thái và **kết quả đã kiểm guard** để retry. Khi double opt-in memory được bật, bảng hội thoại riêng lưu prompt đã redaction và answer đã duyệt/gửi trong24h; không phải console/audit log, không thu chat nền.
Queue có prompt/context và interaction token ngắn hạn: vẫn là dữ liệu nhạy cảm, cần giới hạn quyền Cloudflare.
Cleanup job/result cũ sau khoảng 48 giờ (cron mỗi giờ; có thể chậm nếu cron lỗi). D1 backup có retention riêng của Cloudflare.
Manager IDs được giữ tới khi revoke; audit quyền là metadata phục vụ điều tra, không lưu nội dung chat hoặc API key.
Có `/forget`, `/memory off` và epoch để xóa/vô hiệu memory cá nhân; dashboard chỉ metadata server. Không có export raw conversation hoặc UI raw trace. Consent TTL không tự gia hạn; xem `CONVERSATIONS.md` cho giới hạn backup/in-flight/cache.

## Triển khai

Không deploy/revoke secret/register commands tự động trong lượt chỉnh mã này.
Keys remote cũ không bị thu hồi bởi việc xoá source. Kiểm tra môi trường staging, rotate/revoke ở nhà cung cấp khi chuyển nguồn xong.
Chỉ cấp quyền Discord tối thiểu cho chat. Nếu thêm ban/timeout/delete sau này, kiểm RBAC + role hierarchy + xác nhận + audit riêng;
không để model “đề xuất” biến thành lệnh quản trị được thực thi trực tiếp.

## Hội thoại và policy mới

Migration0008–0009: draft actor+guild+revision+version, CAS và kiểm quyền manager atomic; global pause chỉ owner DM có xác nhận. Global pause chặn mọi rank và được kiểm trước từng AI fetch/retry và từng chunk giao tin. Memory user+channel+guild/DM tách biệt; history chỉ user/assistant, input guard kiểm toàn context. Tối đa3 pending jobs/phiên, FIFO, retry contention120s với12 retries, deadline giao tin60s dưới session lease240s. `/forget` không thu hồi nội dung đã rời Worker hoặc tin đã đăng Discord. Không quảng cáo exactly-once.
