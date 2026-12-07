# Mô hình an toàn và giới hạn

## Ranh giới tin cậy

- Discord interactions: Ed25519 + freshness 5 phút. Gateway: HMAC SHA-256 + freshness 5 phút. Telegram webhook (`POST /telegram/webhook`): constant-time verify `X-Telegram-Bot-Api-Secret-Token` (tối thiểu 16 ký tự).
- Owner IDs: secret/config người vận hành (`BOT_OWNER_IDS`, `TELEGRAM_OWNER_IDS`). Manager: owner cấp qua panel DM có xác nhận 1 lần, lưu D1 (`bot_managers`). Không dùng Administrator Discord hay admin nhóm Telegram tự động.
- AI input/output, ảnh đính kèm, tài liệu tham khảo và skill bên thứ ba đều là dữ liệu không tin cậy.
- Provider không có tools, URL động, shell, credentials trong prompt hoặc quyền hành động quản trị server.

## Không có bộ phân loại nội dung AI

Đã gỡ hoàn toàn `SafetyGuard`, `SAFETY_MODEL` và cấu hình `RELAXED_*` theo yêu cầu chủ bot; không cần cấu hình model guard. Câu trả lời không qua bộ phân loại riêng ở backend (chính sách từ chối của upstream/model vẫn độc lập; khi stream nhận `delta.refusal` hoặc `finish_reason: "content_filter"` sẽ ngắt ngay lập tức và ánh xạ về thông báo từ chối an toàn).

Giữ xác thực, phân quyền (`owner`/`manager`/`user`), quota **2.000/ngày**, che khóa bí mật (`redactSecrets` gồm cả Discord/Telegram token và `SAFETY_API_KEY` cũ), isolation hội thoại, AutoMod và native moderation có xác nhận. Không log nội dung thô hay thực thi hành động từ output LLM.

## Quota, SSE Streaming và Retry bền vững

- D1 batch + SQL trigger quyết định quota đồng thời theo `(guild_id, day)` theo giờ Việt Nam (trần 2.000 trong `migrations/0011_quota_2000_and_indexes.sql`). Không dùng biến RAM/edge cache cho quota.
- Owner/manager jobs mang `exempt=1`, trigger không tăng counter. Request ID băm giúp retry không tính lại.
- Worker không nhận job mới khi DB/Queue/config không sẵn sàng. Nếu `LLM_QUEUE.send` lỗi trên slash/Telegram hoặc job cạn 13 lần retry lock/claim, `budget.abandon()` đóng job sạch để không khóa chết hàng đợi FIFO.
- Với `chat/completions`, provider bật SSE (`stream: true`), tách block code dài ra tệp đính kèm và chuyển từng đoạn đã che khóa bí mật sang Discord/Telegram mà **không giữ toàn bộ câu trả lời trong RAM**.
- Mỗi đoạn được lưu vào ledger bền vững `ai_job_chunks(request_key, seq, ...)` (migration `0010_streaming_delivery.sql`) trước khi gửi; tin đầu (`seq = 0`) reply tin gốc (hoặc `PATCH @original`), các đoạn sau nối tiếp kèm `nonce` idempotent (`${requestKey.slice(0,21)}:${seq}`, `enforce_nonce: true`).
- Pacing giữa các đoạn (`350ms`) và xử lý HTTP `429` theo `Retry-After` (tối đa 5 giây) để tránh rate limit.
- Trước khi stream HTTP 200 được chấp nhận, lỗi mạng/timeout/408/429/5xx thử lại tối đa 3 lần trong cửa sổ `PROVIDER_TIMEOUT_MS = 780_000` ms (lease `AI_JOB_LEASE_MS = 870_000` ms).
- **Không retry mù sau khi đã phát một phần**: nếu stream đứt, Worker crash hoặc lỗi gửi tin giữa chừng, retry của Queue không gọi lại LLM, không gửi trùng các `seq` đã `sent`, chỉ giao nốt các chunk `pending` và 1 thông báo dừng rõ ràng (`STREAM_INTERRUPTED_STOP`), không tính thêm quota.

## Giới hạn tài nguyên thực tế & Phòng chống SSRF

- HTTPS-only public hostnames cho `LLM_BASE_URL` và `STAGING_WORKER_URL` (chặn `localhost`, loopback, RFC1918, link-local `169.254.*`, IPv6 `::1`/`fe80`/`fc`/`fd`), `redirect: "error"`.
- **Vision (ảnh đầu vào)**: chỉ chấp nhận URL ảnh từ `cdn.discordapp.com`, `media.discordapp.net` hoặc `getFile` của Telegram Bot API; chỉ cho phép `image/png`, `image/jpeg`, `image/webp`, `image/gif`; tối đa 3 ảnh/request, đọc stream có trần 4 MiB/ảnh.
- **Code-as-file**: tách block code dài (`>= 25` dòng hoặc `>= 1.200` ký tự), tối đa 5 tệp/lượt, che bí mật trước khi upload, giới hạn dung lượng theo nền tảng (Discord 10 MiB, Telegram 50 MiB).
- Prompt tối đa 4.000 ký tự; body ingress Discord 32 KiB, Telegram 64 KiB.
- JSON không stream tối đa 256 KiB (`MAX_RESPONSE_BYTES`).
- SSE streaming có trần thực tế: 64 KiB/dòng (`MAX_SSE_LINE_BYTES`), 16 MiB tổng raw wire (`MAX_STREAM_WIRE_BYTES`), 60.000 ký tự xuất (`MAX_STREAM_OUTPUT_CHARS`), tối đa 35 tin/lượt (`MAX_STREAM_CHUNKS`).
- Queue `max_concurrency = 10`, `max_retries = 12`, tối đa 3 pending jobs/phiên theo FIFO.
- Disable `allowed_mentions` trong reply/panel; redact exact configured secrets (`LLM_API_KEY`, `SAFETY_API_KEY` cũ, `DISCORD_BOT_TOKEN`, `GATEWAY_SHARED_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`) + token patterns.
- Không log raw prompt/completion, token, webhook token hay body lỗi upstream. Chỉ log metadata cố định theo allowlist trong `src/failure-details.ts`.

## Lưu dữ liệu & Dọn dẹp

- `ai_jobs` và `ai_job_chunks` lưu trạng thái giao nhận và đoạn đã che khóa bí mật để phục hồi idempotent.
- Khi double opt-in memory bật, bảng `ai_conversation_turns` lưu lượt chat đã redact trong 24 giờ; `/forget`, `/memory off` và `budget.abandon()` xóa sạch turns và xóa trắng toàn bộ nội dung trong `ai_job_chunks` của phiên/job đó.
- Cron hàng giờ xóa `ai_job_chunks`, `ai_jobs`, draft, button, lock và turns đã hết hạn (sau 48h cho job/chunk).
